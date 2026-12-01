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

from felyrics_host.manifest import (
    DockView,
    PluginError,
    StageView,
    load_manifest,
)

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

STAGE_VIEW = {
    "id": "player",
    "title": "Media player",
    "entry": "ui/player.html",
}

DOCK_VIEW = {
    "id": "inspector",
    "title": "Media inspector",
    "entry": "ui/inspector.html",
    "defaultLocation": "right",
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

    def dock_package(self, views):
        package = self.package()
        package["felyrics"]["contributes"]["dockViews"] = views
        return package

    def test_a_scoped_name_derives_the_id(self):
        manifest = load_manifest(self.write(self.package()))

        self.assertEqual(manifest.id, "felyrics.echo")
        self.assertEqual(manifest.api, 1)
        self.assertEqual(manifest.python, "echo_plugin:serve")
        self.assertEqual(manifest.engines_python, ">=3.10")
        self.assertEqual(manifest.methods, ("probe",))
        self.assertEqual(manifest.internal, ("probe",))
        self.assertEqual(manifest.stage_views, ())
        self.assertEqual(manifest.dock_views, ())
        self.assertEqual(manifest.directory.name, "felyrics.echo")

    def test_a_plain_name_with_publisher_derives_the_same_id(self):
        package = self.package()
        package["name"] = "echo"
        package["publisher"] = "felyrics"

        manifest = load_manifest(self.write(package))

        self.assertEqual(manifest.id, "felyrics.echo")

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

    def test_a_scoped_name_must_not_declare_publisher(self):
        package = self.package()
        package["publisher"] = "felyrics"

        error = self.expect("core/manifest-invalid", package)

        self.assertIn("publisher", [issue["path"] for issue in error.issues])

    def test_a_plain_name_requires_publisher(self):
        package = self.package()
        package["name"] = "echo"

        error = self.expect(
            "core/manifest-invalid", package, directory="echo"
        )

        self.assertIn("publisher", [issue["path"] for issue in error.issues])

    def test_the_directory_must_match_the_id(self):
        error = self.expect(
            "core/identity-mismatch",
            self.package(),
            directory="felyrics.other",
        )

        self.assertEqual(error.issues[0]["path"], "directory")

    def test_unknown_key_inside_felyrics_is_refused(self):
        package = self.package()
        package["felyrics"]["wat"] = True

        error = self.expect("core/manifest-invalid", package)

        self.assertIn("felyrics.wat", [issue["path"] for issue in error.issues])

    def test_unknown_key_inside_backend_is_refused(self):
        package = self.package()
        package["felyrics"]["backend"]["worker"] = "worker.js"

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.backend.worker",
            [issue["path"] for issue in error.issues],
        )

    def test_unknown_key_inside_contributes_is_refused(self):
        package = self.package()
        package["felyrics"]["contributes"]["hooks"] = []

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.contributes.hooks",
            [issue["path"] for issue in error.issues],
        )

    def test_an_unsupported_api_is_its_own_error(self):
        package = self.package()
        package["felyrics"]["api"] = 2

        self.expect("core/api-unsupported", package)

    def test_api_must_be_an_integer(self):
        package = self.package()
        package["felyrics"]["api"] = True

        error = self.expect("core/manifest-invalid", package)

        self.assertIn("felyrics.api", [issue["path"] for issue in error.issues])

    def test_a_host_field_is_refused(self):
        package = self.package()
        package["felyrics"]["host"] = "renderer"

        error = self.expect("core/manifest-invalid", package)

        self.assertEqual(
            [issue["path"] for issue in error.issues], ["felyrics.host"]
        )

    def test_a_workers_field_is_refused(self):
        package = self.package()
        package["felyrics"]["workers"] = {"build": "worker.js"}

        error = self.expect("core/manifest-invalid", package)

        self.assertEqual(
            [issue["path"] for issue in error.issues], ["felyrics.workers"]
        )

    def test_exec_is_not_a_backend(self):
        package = self.package()
        package["felyrics"]["backend"]["exec"] = "bin/plugin"

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.backend.exec",
            [issue["path"] for issue in error.issues],
        )

    def test_a_python_backend_requires_engines(self):
        package = self.package()
        del package["felyrics"]["engines"]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.engines", [issue["path"] for issue in error.issues]
        )

    def test_engines_need_a_python_backend(self):
        package = self.package()
        del package["felyrics"]["backend"]
        del package["felyrics"]["contributes"]["internal"]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.engines", [issue["path"] for issue in error.issues]
        )

    def test_internal_is_required_with_a_backend(self):
        package = self.package()
        del package["felyrics"]["contributes"]["internal"]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.contributes.internal",
            [issue["path"] for issue in error.issues],
        )

    def test_internal_is_forbidden_without_a_backend(self):
        package = self.package()
        del package["felyrics"]["backend"]
        del package["felyrics"]["engines"]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.contributes.internal",
            [issue["path"] for issue in error.issues],
        )

    def test_method_names_are_lowercase_kebab(self):
        package = self.package()
        package["felyrics"]["contributes"]["methods"] = ["Probe"]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.contributes.methods[0]",
            [issue["path"] for issue in error.issues],
        )

    def test_python_target_shape_is_checked(self):
        package = self.package()
        package["felyrics"]["backend"]["python"] = "not-a-target"

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.backend.python",
            [issue["path"] for issue in error.issues],
        )

    def test_an_unsatisfied_engine_is_reported(self):
        package = self.package()
        package["felyrics"]["engines"]["python"] = ">=99.0"

        self.expect("core/engine-unsatisfied", package)

    def test_version_must_be_semver(self):
        package = self.package()
        package["version"] = "1.0"

        error = self.expect("core/manifest-invalid", package)

        self.assertIn("version", [issue["path"] for issue in error.issues])

    def test_main_must_stay_inside_the_package(self):
        package = self.package()
        package["main"] = "../escape.js"

        error = self.expect("core/manifest-invalid", package)

        self.assertIn("main", [issue["path"] for issue in error.issues])

    def test_duplicate_methods_are_refused(self):
        package = self.package()
        package["felyrics"]["contributes"]["methods"] = ["probe", "probe"]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.contributes.methods[1]",
            [issue["path"] for issue in error.issues],
        )

    def test_a_ts_only_plugin_needs_no_internal(self):
        package = self.package()
        del package["felyrics"]["backend"]
        del package["felyrics"]["engines"]
        del package["felyrics"]["contributes"]["internal"]

        manifest = load_manifest(self.write(package))

        self.assertIsNone(manifest.python)
        self.assertEqual(manifest.internal, ())

    def test_a_broken_package_json_is_manifest_invalid(self):
        path = self.root / "felyrics.echo"
        path.mkdir()
        (path / "package.json").write_text("{not json", encoding="utf-8")

        with self.assertRaises(PluginError) as caught:
            load_manifest(path)

        self.assertEqual(caught.exception.code, "core/manifest-invalid")

    def test_a_missing_package_json_is_manifest_invalid(self):
        path = self.root / "felyrics.echo"
        path.mkdir()

        with self.assertRaises(PluginError) as caught:
            load_manifest(path)

        self.assertEqual(caught.exception.code, "core/manifest-invalid")

    def test_commands_are_not_part_of_the_contract(self):
        package = self.package()
        package["felyrics"]["contributes"]["commands"] = [
            {"id": "pick-audio", "title": "Pick audio"},
        ]

        error = self.expect("core/manifest-invalid", package)

        self.assertIn(
            "felyrics.contributes.commands",
            [issue["path"] for issue in error.issues],
        )


    def test_stage_views_are_carried_on_the_manifest(self):
        package = self.package()
        package["felyrics"]["contributes"]["stageViews"] = [STAGE_VIEW]

        manifest = load_manifest(self.write(package))

        self.assertEqual(
            manifest.stage_views,
            (StageView("player", "Media player", "ui/player.html"),),
        )

    def test_a_stage_view_id_is_required_and_lowercase_kebab(self):
        views = [
            {"title": "Player", "entry": "ui/player.html"},
            {**STAGE_VIEW, "id": "Player"},
            {**STAGE_VIEW, "id": ""},
        ]

        for view in views:
            package = self.package()
            package["felyrics"]["contributes"]["stageViews"] = [view]

            self.assertEqual(
                self.issue_paths(package),
                ["felyrics.contributes.stageViews[0].id"],
            )

    def test_a_stage_view_title_is_required_and_non_empty(self):
        views = [
            {"id": "player", "entry": "ui/player.html"},
            {**STAGE_VIEW, "title": ""},
        ]

        for view in views:
            package = self.package()
            package["felyrics"]["contributes"]["stageViews"] = [view]

            self.assertEqual(
                self.issue_paths(package),
                ["felyrics.contributes.stageViews[0].title"],
            )

    def test_a_stage_view_entry_is_required_and_inside_the_package(self):
        entries = [
            None,
            "",
            "/ui/player.html",
            "../player.html",
            "ui/../player.html",
        ]

        for entry in entries:
            view = {"id": "player", "title": "Media player"}

            if entry is not None:
                view["entry"] = entry

            package = self.package()
            package["felyrics"]["contributes"]["stageViews"] = [view]

            self.assertEqual(
                self.issue_paths(package),
                ["felyrics.contributes.stageViews[0].entry"],
            )

    def test_stage_view_ids_are_unique_within_the_plugin(self):
        package = self.package()
        package["felyrics"]["contributes"]["stageViews"] = [
            STAGE_VIEW,
            {**STAGE_VIEW, "title": "Again"},
        ]

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.stageViews[1].id"],
        )

    def test_unknown_keys_inside_a_stage_view_are_refused(self):
        package = self.package()
        package["felyrics"]["contributes"]["stageViews"] = [
            {**STAGE_VIEW, "widget": True}
        ]

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.stageViews[0].widget"],
        )

    def test_stage_views_must_be_an_array_of_view_objects(self):
        package = self.package()
        package["felyrics"]["contributes"]["stageViews"] = {}

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.stageViews"],
        )

        package = self.package()
        package["felyrics"]["contributes"]["stageViews"] = [True]

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.stageViews[0]"],
        )

    def test_dock_views_are_carried_on_the_manifest(self):
        package = self.dock_package([DOCK_VIEW])

        manifest = load_manifest(self.write(package))

        self.assertEqual(
            manifest.dock_views,
            (
                DockView(
                    "inspector",
                    "Media inspector",
                    "ui/inspector.html",
                    "right",
                ),
            ),
        )

    def test_every_dock_location_is_accepted(self):
        for location in ("left", "right", "bottom"):
            package = self.dock_package(
                [{**DOCK_VIEW, "defaultLocation": location}]
            )

            manifest = load_manifest(self.write(package))

            self.assertEqual(manifest.dock_views[0].default_location, location)

    def test_a_dock_view_id_is_required_and_lowercase_kebab(self):
        missing = {key: value for key, value in DOCK_VIEW.items() if key != "id"}
        views = [
            missing,
            {**DOCK_VIEW, "id": "Inspector"},
            {**DOCK_VIEW, "id": ""},
        ]

        for view in views:
            self.assertEqual(
                self.issue_paths(self.dock_package([view])),
                ["felyrics.contributes.dockViews[0].id"],
            )

    def test_a_dock_view_title_is_required_and_non_empty(self):
        missing = {
            key: value for key, value in DOCK_VIEW.items() if key != "title"
        }

        for view in (missing, {**DOCK_VIEW, "title": ""}):
            self.assertEqual(
                self.issue_paths(self.dock_package([view])),
                ["felyrics.contributes.dockViews[0].title"],
            )

    def test_a_dock_view_entry_is_required_and_inside_the_package(self):
        entries = [
            None,
            "",
            "/ui/inspector.html",
            "../inspector.html",
            "ui/../inspector.html",
        ]

        for entry in entries:
            view = {key: value for key, value in DOCK_VIEW.items() if key != "entry"}

            if entry is not None:
                view["entry"] = entry

            self.assertEqual(
                self.issue_paths(self.dock_package([view])),
                ["felyrics.contributes.dockViews[0].entry"],
            )

    def test_a_dock_view_default_location_is_required_and_known(self):
        missing = {
            key: value
            for key, value in DOCK_VIEW.items()
            if key != "defaultLocation"
        }
        views = [
            missing,
            {**DOCK_VIEW, "defaultLocation": ""},
            {**DOCK_VIEW, "defaultLocation": "top"},
            {**DOCK_VIEW, "defaultLocation": 1},
        ]

        for view in views:
            self.assertEqual(
                self.issue_paths(self.dock_package([view])),
                ["felyrics.contributes.dockViews[0].defaultLocation"],
            )

    def test_dock_view_ids_are_unique_within_the_plugin(self):
        package = self.dock_package(
            [DOCK_VIEW, {**DOCK_VIEW, "title": "Again"}]
        )

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.dockViews[1].id"],
        )

    def test_stage_and_dock_views_share_one_id_space(self):
        package = self.dock_package([{**DOCK_VIEW, "id": "player"}])
        package["felyrics"]["contributes"]["stageViews"] = [STAGE_VIEW]

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.dockViews[0].id"],
        )

    def test_a_stage_view_still_refuses_default_location(self):
        package = self.package()
        package["felyrics"]["contributes"]["stageViews"] = [
            {**STAGE_VIEW, "defaultLocation": "left"}
        ]

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.stageViews[0].defaultLocation"],
        )

    def test_unknown_keys_inside_a_dock_view_are_refused(self):
        package = self.dock_package([{**DOCK_VIEW, "widget": True}])

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.dockViews[0].widget"],
        )

    def test_dock_views_must_be_an_array_of_view_objects(self):
        self.assertEqual(
            self.issue_paths(self.dock_package({})),
            ["felyrics.contributes.dockViews"],
        )

        self.assertEqual(
            self.issue_paths(self.dock_package([True])),
            ["felyrics.contributes.dockViews[0]"],
        )

    def test_bg_views_are_still_refused(self):
        package = self.package()
        package["felyrics"]["contributes"]["bgViews"] = []

        self.assertEqual(
            self.issue_paths(package),
            ["felyrics.contributes.bgViews"],
        )


if __name__ == "__main__":
    unittest.main()
