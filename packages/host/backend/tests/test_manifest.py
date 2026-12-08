"""Manifest validation: the gate that runs before any plugin code.

Standard library only. Run with:
    python -m unittest discover -s packages/host/backend/tests -v
"""

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from felyrics_host.manifest import PluginError, load_manifest

BASE = {
    "name": "@felyrics/echo",
    "version": "0.1.0",
    "author": "Fixture Author",
    "main": "dist/index.js",
    "felyrics": {
        "api": 1,
        "backend": {"python": "echo_plugin:serve"},
        "engines": {"python": ">=3.10"},
        "contributes": {
            "methods": ["probe"],
            "internal": ["probe"],
        },
    },
}


class ManifestTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def write(self, package, directory="felyrics.echo"):
        path = self.root / directory
        path.mkdir(parents=True, exist_ok=True)
        (path / "package.json").write_text(
            json.dumps(package), encoding="utf-8"
        )
        return path

    def package(self):
        return copy.deepcopy(BASE)

    def expect(self, code, package, directory="felyrics.echo"):
        path = self.write(package, directory)

        with self.assertRaises(PluginError) as caught:
            load_manifest(path)

        self.assertEqual(caught.exception.code, code)
        return caught.exception

    def issue_paths(self, package, directory="felyrics.echo"):
        error = self.expect("core/manifest-invalid", package, directory)
        return sorted(issue["path"] for issue in error.issues)

    def test_a_windows_reserved_device_name_cannot_lead_the_id(self):
        for word in ("con", "prn", "aux", "nul", "com1", "lpt1"):
            scoped = self.package()
            scoped["name"] = f"@{word}/media"

            error = self.expect("core/manifest-invalid", scoped)
            self.assertEqual(
                [issue["path"] for issue in error.issues], ["name"]
            )

            plain = self.package()
            plain["name"] = "media"
            plain["publisher"] = word

            error = self.expect("core/manifest-invalid", plain)
            self.assertEqual(
                [issue["path"] for issue in error.issues], ["publisher"]
            )

    def test_a_reserved_word_away_from_the_first_segment_is_accepted(self):
        cases = (
            ("@console/media", "console.media"),
            ("@con-sole/media", "con-sole.media"),
            ("@media/con", "media.con"),
        )

        for name, directory in cases:
            package = self.package()
            package["name"] = name

            manifest = load_manifest(self.write(package, directory))
            self.assertEqual(manifest.id, directory)

        plain = self.package()
        plain["name"] = "con"
        plain["publisher"] = "media"

        manifest = load_manifest(self.write(plain, "media.con"))
        self.assertEqual(manifest.id, "media.con")

    def test_the_directory_must_match_the_id(self):
        error = self.expect(
            "core/identity-mismatch",
            self.package(),
            directory="felyrics.other",
        )

        self.assertEqual(error.issues[0]["path"], "directory")

    def test_a_missing_package_json_is_manifest_invalid(self):
        path = self.root / "felyrics.echo"
        path.mkdir()

        with self.assertRaises(PluginError) as caught:
            load_manifest(path)

        self.assertEqual(caught.exception.code, "core/manifest-invalid")

    def test_bg_views_are_still_refused(self):
        package = self.package()
        package["felyrics"]["contributes"]["bgViews"] = []

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.bgViews"],
        )


if __name__ == "__main__":
    unittest.main()
