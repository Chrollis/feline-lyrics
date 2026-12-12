"""The object a plugin's `serve()` receives.

It is deliberately narrow: the plugin learns its identity, the api it was
written against, and the two things the host owns -- method registration and
job directories. Everything else -- the process, stdio, the protocol envelope --
stays with the host, so a plugin cannot write a read loop or invent a second
registry.
"""

from __future__ import annotations

import os
import re
import shutil
import stat
import uuid
from pathlib import Path
from urllib.parse import quote

from . import runtime
from .errors import ServiceError
from .registry import Handler, Registry

# The origin `jobUrl` mints. It is fixed until the app learns to configure it;
# plugins never see the cache path behind it.
JOB_SCHEME = "app://job"

# The metadata file `new_job` writes so the plugin can find the previous job of
# the same kind after the directories were flattened. It is not served: the URL
# resolver refuses dot files.
KIND_FILE = ".kind"

# Staging stays beside the final job directory so publication is one rename on
# the same volume.
STAGING_PREFIX = ".felyrics-stage-"

_JOB_NAME = re.compile(r"[0-9a-f]{32}\Z")

_DirectoryIdentity = tuple[int, int]


class BackendContext:
    """The plugin's view of the host backend; attributes are read-only."""

    def __init__(
        self,
        plugin_id: str,
        api: int,
        jobs: tuple[str, ...],
        registry: Registry,
    ) -> None:
        self._plugin_id = plugin_id
        self._api = api
        self._jobs = jobs
        self._registry = registry
        self._staged_jobs: dict[Path, Path] = {}
        self._published_jobs: dict[Path, _DirectoryIdentity] = {}

    @property
    def plugin_id(self) -> str:
        """The derived id, for example `felyrics.media`."""

        return self._plugin_id

    @property
    def api(self) -> int:
        """The `felyrics.api` the plugin declared."""

        return self._api

    def method(self, name: str, handler: Handler) -> None:
        """Registers an internal method; only valid during `serve()`."""

        self._registry.register(name, handler)

    def new_job(self, kind: str) -> Path:
        """Creates a hidden staging job directory and returns its absolute path.

        The host owns the layout; a plugin names the result kind, never a path,
        so the cache shape can change without every plugin agreeing on it. The
        previous job is left in place until the plugin's result is complete,
        because the renderer may still be reading it. The returned directory is
        private until `publish_job` renames it to its final UUID name.

        Each plugin gets its own bucket under `<cache>/jobs/<plugin id>/`, so
        two plugins cannot prune each other's results and a URL can name its
        owner without an in-memory table. The `.kind` marker is what keeps
        "drop the previous stills" working without teaching the URL about kinds.
        """

        if kind not in self._jobs:
            raise ServiceError(
                "core/internal",
                f"{self._plugin_id} does not declare job kind {kind!r}",
            )

        bucket = runtime.cache_root() / "jobs" / self._plugin_id
        bucket.mkdir(parents=True, exist_ok=True)

        while True:
            name = uuid.uuid4().hex
            final = bucket / name
            staging = bucket / f"{STAGING_PREFIX}{name}"

            if os.path.lexists(final) or os.path.lexists(staging):
                continue

            try:
                staging.mkdir()
            except FileExistsError:
                continue

            break

        try:
            (staging / KIND_FILE).write_text(kind, encoding="utf-8")
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise

        self._staged_jobs[staging] = final

        return staging

    def publish_job(self, job: Path) -> Path:
        """Publishes one staging job with one same-parent rename."""

        self._prune_published_jobs()
        staging = Path(job).expanduser().resolve()
        final = self._staged_jobs.get(staging)

        if final is None:
            raise ServiceError(
                "core/internal",
                f"{job} is not a staging job allocated by {self._plugin_id}",
            )

        try:
            if os.path.lexists(final):
                raise ServiceError(
                    "core/internal",
                    f"job target already exists: {final.name}",
                )

            identity = _directory_identity(staging)
            os.rename(staging, final)
        except BaseException:
            self.discard_job(staging)
            raise

        self._staged_jobs.pop(staging, None)
        self._published_jobs[final] = identity

        return final

    def discard_job(self, job: Path) -> None:
        """Discards one staging allocation owned by this context."""

        staging = Path(job).expanduser().resolve()

        if staging in self._published_jobs:
            return

        if self._staged_jobs.pop(staging, None) is None:
            return

        shutil.rmtree(staging, ignore_errors=True)

    def jobUrl(self, job: Path, file: str) -> str:
        """The URL a file inside `job` is reachable at.

        Spelling follows the plugin contract (`jobUrl`), not Python's usual
        snake_case: both languages name the same capability the same way. The
        plugin id is the first segment, so the app can refuse an id it has not
        discovered even when the directory exists on disk.
        """

        candidate = Path(job).expanduser()

        if not candidate.is_absolute():
            raise ServiceError("core/internal", "jobUrl needs an absolute job path")

        published = candidate.resolve()
        bucket = runtime.cache_root() / "jobs" / self._plugin_id
        expected = self._published_jobs.get(published)

        if (
            published.parent != bucket
            or _JOB_NAME.fullmatch(published.name) is None
            or expected is None
        ):
            raise ServiceError(
                "core/internal",
                f"jobUrl needs a published job directory, not {job}",
            )

        try:
            current = _directory_identity(published)
        except (OSError, ServiceError) as error:
            self._published_jobs.pop(published, None)
            raise ServiceError(
                "core/internal",
                f"jobUrl needs a published job directory, not {job}",
            ) from error

        if current != expected:
            self._published_jobs.pop(published, None)
            raise ServiceError(
                "core/internal",
                f"jobUrl needs a published job directory, not {job}",
            )

        if not (published / KIND_FILE).is_file():
            raise ServiceError(
                "core/internal",
                f"jobUrl needs a published job directory, not {job}",
            )

        return f"{JOB_SCHEME}/{self._plugin_id}/{published.name}/{quote(file)}"

    def _prune_published_jobs(self) -> None:
        """Forgets published paths whose directory object is gone or replaced."""

        for published, expected in tuple(self._published_jobs.items()):
            try:
                current = _directory_identity(published)
            except (OSError, ServiceError):
                self._published_jobs.pop(published, None)
                continue

            if current != expected:
                self._published_jobs.pop(published, None)


def _directory_identity(path: Path) -> _DirectoryIdentity:
    """The stable identity of one directory object, without following links."""

    info = os.stat(path, follow_symlinks=False)

    if not stat.S_ISDIR(info.st_mode):
        raise ServiceError("core/internal", f"job path is not a directory: {path}")

    # The bundled Windows Python reports the NTFS file index in st_ino. A zero
    # means this volume did not provide an identity, so publication fails closed
    # rather than falling back to pathname-only ownership.
    if info.st_ino == 0:
        raise ServiceError(
            "core/internal",
            f"job directory has no stable filesystem identity: {path}",
        )

    return (info.st_dev, info.st_ino)
