import shlex
import shutil
import unittest
from unittest import mock

from ctx_installer.manifest_store import ManifestStore
from ctx_installer.stage import StageDirectory
from tests.ctx_installer_managed_case import (
    ManagedCase,
    RecordReturningRunner,
)
from tests.ctx_installer_world import FakeRunner


class TestUnmanagedInstall(ManagedCase):
    def install_managed(self) -> None:
        self.install_personal()
        code, _, errors = self.run_installer("--managed")
        self.assertEqual((code, errors), (0, ""))
        # What a Claude Code session then writes by itself.
        self.world.write_records({"ctx@claude-code-ctx": [{"scope": "managed"}]})
        root = str(self.world.managed_layout.root_directory)
        self.world.write_json(
            self.world.layout.known_file,
            {"claude-code-ctx": {"source": {"source": "directory", "path": root}}},
        )
        self.runner = FakeRunner(self.world)

    def assert_back(self, data: dict[str, bytes]) -> None:
        layout = self.world.managed_layout
        self.assertFalse(layout.drop_in_file.exists())
        self.assertFalse(layout.root_directory.exists())
        self.assert_personal_works()
        self.assertEqual(self.world.read_data(), data)

    def test_returns_to_the_personal_mod_and_keeps_the_data(self) -> None:
        self.install_managed()
        data = self.world.read_data()

        code, output, errors = self.run_installer("--unmanaged")

        self.assertEqual((code, errors), (0, ""))
        self.assertIn("installed from 0123456 as a personal mod.", output)
        self.assertIn("Restart open Claude Code sessions", output)
        self.assertIn("Restored", output)
        self.assert_back(data)
        self.assertEqual(self.world.list_data_copies(), [])
        layout = self.world.managed_layout
        self.assertEqual(
            self.runner.root_calls,
            [
                ["/bin/rm", "-f", str(layout.drop_in_file)],
                ["/bin/rm", "-rf", str(layout.root_directory)],
            ],
        )
        events = [e for e in self.runner.events if not e.startswith("plugin validate")]
        self.assertEqual(
            events[:3],
            [
                "sudo /bin/rm",
                "plugin marketplace remove claude-code-ctx",
                "sudo /bin/rm",
            ],
        )

    def test_without_confirmation_nothing_changes(self) -> None:
        self.install_managed()
        self.world.terminal.is_confirming = False

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("Not confirmed", errors)
        self.assertEqual(self.runner.root_calls, [])
        self.assert_managed_works()

    def test_nothing_managed_needs_no_root(self) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.world.terminal.questions.clear()

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(self.runner.root_calls, [])
        self.assertEqual(self.world.terminal.questions, [])
        self.assert_back(data)

    def test_a_second_run_finishes_after_each_failure(self) -> None:
        failures: list[tuple[str, object]] = [
            ("failing_root_step", 0),
            ("failing_root_step", 1),
            ("failing_command", ["plugin", "marketplace", "remove"]),
            ("failing_command", ["plugin", "marketplace", "add"]),
            ("failing_command", ["plugin", "install"]),
        ]
        for name, value in failures:
            for is_after in (False, True):
                with self.subTest(name=name, value=value, is_after=is_after):
                    self.setUp()
                    self.install_managed()
                    data = self.world.read_data()
                    manifest = self.world.layout.manifest_file.read_text()
                    stages = self.world.list_stages()
                    setattr(self.runner, name, value)
                    self.runner.is_failing_after_effect = is_after

                    code, _, errors = self.run_installer("--unmanaged")

                    self.assertEqual(code, 1)
                    layout = self.world.managed_layout
                    self.assertEqual(
                        "still active" in errors, layout.drop_in_file.exists()
                    )
                    self.assertIn("State reached:", errors)
                    command = shlex.join(["--unmanaged", *self.account_directories])
                    self.assertIn(command, errors)
                    self.assertEqual(self.world.read_data(), data)
                    self.assertEqual(
                        self.world.layout.manifest_file.read_text(), manifest
                    )
                    self.assertEqual(self.world.list_stages(), stages)

                    self.runner = FakeRunner(self.world)
                    code, _, errors = self.run_installer("--unmanaged")
                    self.assertEqual((code, errors), (0, ""))
                    self.assert_back(data)
                    self.assertEqual(len(self.world.list_stages()), 1)

    def test_an_interrupted_roll_back_still_recovers_the_data(self) -> None:
        for target in (ManifestStore, StageDirectory):
            with self.subTest(target=target.__name__):
                self.setUp()
                self.install_managed()
                data = self.world.read_data()
                self.runner.is_data_dropped_on_remove = True
                self.runner.failing_command = ["plugin", "marketplace", "remove"]
                self.runner.is_failing_after_effect = True
                name = "restore" if target is ManifestStore else "remove"

                with mock.patch.object(target, name, side_effect=KeyboardInterrupt):
                    code, _, errors = self.run_installer("--unmanaged")

                self.assertEqual(code, 1)
                self.assertEqual(self.world.read_data(), data)
                self.assertIn("interrupted", errors)
                self.assertIn("claude failed Stop.", errors)
                self.assertIn("State reached:", errors)
                self.assertIn("Run again:", errors)

    def test_a_foreign_drop_in_is_left_alone(self) -> None:
        self.install_managed()
        self.world.managed_layout.drop_in_file.write_text('{"model": "x"}')

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("not a file this installer writes", errors)
        self.assertEqual(self.runner.root_calls, [])

    def test_prerequisite_failure_keeps_the_organization_copy(self) -> None:
        self.install_managed()
        self.world.has_plugin_manifest = False

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertEqual(self.runner.root_calls, [])
        self.assert_managed_works()

    def test_one_release_is_read_and_installed(self) -> None:
        self.install_managed()
        data = self.world.read_data()
        self.runner.is_second_fetch_failing = True

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual((code, errors), (0, ""))
        self.assertEqual([call[0] for call in self.runner.git_calls].count("fetch"), 1)
        self.assert_back(data)

    def test_an_invalid_release_is_refused_before_anything_goes(self) -> None:
        for case in ("manifest", "validator"):
            with self.subTest(case=case):
                self.setUp()
                self.install_managed()
                if case == "manifest":
                    self.world.raw_plugin_manifest = (
                        b'{"name": "ctx", "version": "9.9.9"}'
                    )
                else:
                    self.runner.failing_command = ["plugin", "validate"]

                code, _, errors = self.run_installer("--unmanaged")

                self.assertEqual(code, 1, errors)
                self.assertEqual(self.runner.root_calls, [])
                self.assert_managed_works()

    def test_a_linked_marketplace_folder_is_refused_before_anything_goes(self) -> None:
        self.install_managed()
        folder = self.world.layout.marketplace_directory / ".claude-plugin"
        folder.rename(self.world.root / "moved")
        folder.symlink_to(self.world.root / "moved")

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("is a link", errors)
        self.assertEqual(self.runner.root_calls, [])
        self.assert_managed_works()

    def test_left_over_temporary_drop_in_is_removed_without_a_drop_in(self) -> None:
        self.install_personal()
        layout = self.world.managed_layout
        layout.drop_in_directory.mkdir(parents=True)
        for path in (layout.settings_directory, layout.drop_in_directory):
            path.chmod(0o755)
        temporary = layout.drop_in_directory / ".50-ctx.json.new"
        temporary.write_text("{")

        code, output, errors = self.run_installer("--unmanaged")

        self.assertEqual((code, errors), (0, ""))
        self.assertIn(f"Removed as root:\n  {temporary}\n", output)
        self.assertEqual(self.runner.root_calls, [["/bin/rm", "-f", str(temporary)]])
        self.assertFalse(temporary.exists())

    def test_another_plugin_of_the_marketplace_stops_before_anything_goes(self) -> None:
        self.install_managed()
        records = self.world.read_records()
        records["other@claude-code-ctx"] = [{"scope": "user"}]
        self.world.write_records(records)
        self.world.terminal.questions.clear()

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("other@claude-code-ctx", errors)
        self.assertEqual(self.world.terminal.questions, [])
        self.assertEqual(self.runner.root_calls, [])
        self.assert_managed_works()

    def test_managed_record_goes_when_no_session_registered_the_folder(self) -> None:
        self.install_managed()
        data = self.world.read_data()
        self.world.write_json(self.world.layout.known_file, {})

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual((code, errors), (0, ""))
        records = self.world.read_records()["ctx@claude-code-ctx"]
        self.assertEqual([entry["scope"] for entry in records], ["user"])
        self.assert_back(data)
        self.runner = FakeRunner(self.world)
        self.assertEqual(self.run_installer()[0], 0)

    def test_a_root_folder_without_a_manifest_is_never_registered(self) -> None:
        self.install_managed()
        data = self.world.read_data()
        self.world.write_json(self.world.layout.known_file, {})
        self.world.managed_layout.root_manifest_file.unlink()

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual((code, errors), (0, ""))
        root = str(self.world.managed_layout.root_directory)
        self.assertFalse([call for call in self.runner.claude_calls if root in call])
        self.assert_back(data)

    def test_a_managed_record_that_stays_fails_with_the_way_out(self) -> None:
        self.install_managed()
        self.runner = RecordReturningRunner(self.world)

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("still records ctx@claude-code-ctx as managed", errors)
        self.assertIn("Run again:", errors)

    def test_the_personal_stage_is_validated_before_anything_goes(self) -> None:
        self.install_managed()
        manifest = self.world.layout.manifest_file
        previous = manifest.read_text()
        stages = self.world.list_stages()
        marketplace = str(self.world.layout.marketplace_directory)
        self.runner.failing_command = ["plugin", "validate", marketplace]

        code, _, errors = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("State reached: the organization's copy is still active", errors)
        self.assertEqual(self.runner.root_calls, [])
        self.assertEqual(manifest.read_text(), previous)
        self.assertEqual(self.world.list_stages(), stages)
        self.assert_managed_works()

    def test_nothing_is_validated_after_the_removal_starts(self) -> None:
        self.install_managed()

        self.run_installer("--unmanaged")

        events = self.runner.events
        after = events[events.index("sudo /bin/rm") :]
        self.assertFalse([e for e in after if e.startswith("plugin validate")])

    def test_preview_names_the_registration_that_goes(self) -> None:
        self.install_managed()
        line = "Removed as you: the claude-code-ctx marketplace registration"

        _, output, _ = self.run_installer("--unmanaged")

        self.assertIn(line, output)
        self.runner = FakeRunner(self.world)
        _, output, _ = self.run_installer("--unmanaged")
        self.assertNotIn(line, output)

    def test_a_registration_left_alone_is_still_asked_about(self) -> None:
        self.install_managed()
        layout = self.world.managed_layout
        layout.drop_in_file.unlink()
        shutil.rmtree(layout.root_directory)
        self.world.terminal.questions.clear()
        self.world.terminal.is_confirming = False

        code, output, _ = self.run_installer("--unmanaged")

        self.assertEqual(code, 1)
        self.assertIn("Removed as you: the claude-code-ctx", output)
        self.assertNotIn("Removed as root", output)
        self.assertEqual(len(self.world.terminal.questions), 1)
        self.assertEqual(self.runner.claude_calls, [])


if __name__ == "__main__":
    unittest.main()
