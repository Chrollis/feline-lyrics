"""Job allocation and publication tests for the backend context."""

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from felyrics_host import runtime
from felyrics_host.ctx import KIND_FILE, STAGING_PREFIX, BackendContext
from felyrics_host.errors import ServiceError
from felyrics_host.registry import Registry


class JobPublicationTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.cache = self.root / "cache"
        runtime.configure(self.cache)
        self.context = BackendContext(
            "fixtures.echo",
            1,
            ("audio", "frames"),
            Registry("fixtures.echo"),
        )

    def test_new_job_is_hidden_and_publish_creates_one_final_directory(self):
        staging = self.context.new_job("audio")
        bucket = self.cache / "jobs" / "fixtures.echo"

        self.assertEqual(staging.parent, bucket)
        self.assertTrue(staging.name.startswith(STAGING_PREFIX))
        self.assertEqual((staging / KIND_FILE).read_text(encoding="utf-8"), "audio")
        self.assertEqual(self._final_jobs(), [])

        final = self.context.publish_job(staging)

        self.assertEqual(final.parent, bucket)
        self.assertRegex(final.name, r"^[0-9a-f]{32}$")
        self.assertEqual((final / KIND_FILE).read_text(encoding="utf-8"), "audio")
        self.assertFalse(staging.exists())
        self.assertEqual(self._final_jobs(), [final])
        self.assertEqual(self.context._staged_jobs, {})
        identity = self.context._published_jobs[final]
        info = os.stat(final, follow_symlinks=False)

        self.assertEqual(identity, (info.st_dev, info.st_ino))
        self.assertNotEqual(identity[1], 0)

    def test_publish_failure_removes_and_forgets_staging(self):
        staging = self.context.new_job("frames")
        final = staging.parent / staging.name.removeprefix(STAGING_PREFIX)

        with mock.patch("felyrics_host.ctx.os.rename", side_effect=OSError("no")):
            with self.assertRaises(OSError):
                self.context.publish_job(staging)

        self.assertFalse(staging.exists())
        self.assertFalse(final.exists())
        self.assertEqual(self._final_jobs(), [])
        self.assertEqual(self.context._staged_jobs, {})
        self.assertEqual(self.context._published_jobs, {})

        with self.assertRaises(ServiceError):
            self.context.publish_job(staging)

    def test_publish_refuses_an_existing_final_target(self):
        staging = self.context.new_job("frames")
        final = staging.parent / staging.name.removeprefix(STAGING_PREFIX)
        final.mkdir()
        (final / KIND_FILE).write_text("existing", encoding="utf-8")

        with self.assertRaises(ServiceError):
            self.context.publish_job(staging)

        self.assertFalse(staging.exists())
        self.assertEqual((final / KIND_FILE).read_text(encoding="utf-8"), "existing")
        self.assertEqual(self.context._staged_jobs, {})
        self.assertEqual(self.context._published_jobs, {})

        with self.assertRaises(ServiceError):
            self.context.jobUrl(final, "0001.png")

    def test_unknown_job_is_refused_without_creating_a_target(self):
        unknown = self.cache / "jobs" / "fixtures.echo" / f"{STAGING_PREFIX}unknown"
        unknown.mkdir(parents=True)

        with self.assertRaises(ServiceError):
            self.context.publish_job(unknown)

        self.assertEqual(self._final_jobs(), [])

    def test_job_url_requires_a_published_directory(self):
        staging = self.context.new_job("audio")

        with self.assertRaises(ServiceError):
            self.context.jobUrl(staging, "audio.flac")

        final = self.context.publish_job(staging)

        fabricated = final.parent / ("a" * 32)
        fabricated.mkdir()
        (fabricated / KIND_FILE).write_text("audio", encoding="utf-8")

        with self.assertRaises(ServiceError):
            self.context.jobUrl(fabricated, "audio.flac")

        self.assertEqual(
            self.context.jobUrl(final, "audio.flac"),
            f"app://job/fixtures.echo/{final.name}/audio.flac",
        )

        with self.assertRaises(ServiceError):
            self.context.jobUrl(final.parent / "not-a-job", "audio.flac")

    def test_discard_job_clears_staging_and_leaves_published_final_alone(self):
        published = self.context.publish_job(self.context.new_job("audio"))
        staging = self.context.new_job("frames")
        expected_final = staging.parent / staging.name.removeprefix(STAGING_PREFIX)

        self.assertEqual(self.context._staged_jobs, {staging: expected_final})

        self.context.discard_job(staging)

        self.assertFalse(staging.exists())
        self.assertEqual(self.context._staged_jobs, {})
        self.assertTrue(published.is_dir())
        self.assertEqual(
            self.context.jobUrl(published, "audio.flac"),
            f"app://job/fixtures.echo/{published.name}/audio.flac",
        )

        self.context.discard_job(staging)
        self.context.discard_job(published)

        self.assertTrue(published.is_dir())
        self.assertEqual(
            self.context.jobUrl(published, "audio.flac"),
            f"app://job/fixtures.echo/{published.name}/audio.flac",
        )

    def test_publish_prunes_published_paths_that_no_longer_exist(self):
        old = self.context.publish_job(self.context.new_job("audio"))
        shutil.rmtree(old)

        current = self.context.publish_job(self.context.new_job("frames"))

        self.assertEqual(set(self.context._published_jobs), {current})

    def test_job_url_rejects_a_replacement_at_the_published_pathname(self):
        final = self.context.publish_job(self.context.new_job("audio"))
        original_identity = self.context._published_jobs[final]

        self.assertEqual(
            self.context.jobUrl(final, "audio.flac"),
            f"app://job/fixtures.echo/{final.name}/audio.flac",
        )

        shutil.rmtree(final)
        final.mkdir()
        (final / KIND_FILE).write_text("audio", encoding="utf-8")
        info = os.stat(final, follow_symlinks=False)

        self.assertNotEqual(original_identity, (info.st_dev, info.st_ino))

        with self.assertRaises(ServiceError):
            self.context.jobUrl(final, "audio.flac")

        self.assertNotIn(final, self.context._published_jobs)

    def _final_jobs(self):
        bucket = self.cache / "jobs" / "fixtures.echo"

        if not bucket.is_dir():
            return []

        return sorted(
            entry
            for entry in bucket.iterdir()
            if entry.is_dir()
            and len(entry.name) == 32
            and all(character in "0123456789abcdef" for character in entry.name)
        )


if __name__ == "__main__":
    unittest.main()
