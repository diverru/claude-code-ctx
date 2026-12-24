import json
import shlex
import stat
import sys
import unittest
from pathlib import Path
from unittest import mock

from ctx_installer.data_guard import DataGuard
from ctx_installer.drop_in_store import DropInStore
from ctx_installer.errors import CommandError
from tests.ctx_installer_managed_case import ManagedCase, RecordLeavingRunner
from tests.ctx_installer_world import FakeRunner


class TestManagedInstall(ManagedCase):
    def test_personal_install_becomes_the_organization_mod(self) -> None:
        self.install_personal()
        data = self.world.read_data()

        code, output, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))
        self.assertIn("Restart open Claude Code sessions", output)
        self.assert_managed_works()
        self.assertEqual(self.get_user_records(), [])
        self.assertEqual(self.world.read_data(), data)
        self.assertEqual(self.world.list_data_copies(), [])
        layout = self.world.managed_layout
        stage = layout.root_directory / self.get_root_source()
        files = {
            str(path.relative_to(stage)): path.read_text()
            for path in stage.rglob("*")
            if path.is_file()
        }
        self.assertEqual(files, self.world.plugin_files)
        for path in [layout.drop_in_file, layout.root_manifest_file, stage]:
            mode = 0o755 if path.is_dir() else 0o644
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode, path)
        self.assertEqual(
            json.loads(layout.drop_in_file.read_text()),
            {
                "extraKnownMarketplaces": {
                    "claude-code-ctx": {
                        "source": {
                            "source": "directory",
                            "path": str(layout.root_directory),
                        }
                    }
                },
                "enabledPlugins": {"ctx@claude-code-ctx": True},
                "prependPlugins": ["sec-default@builtin", "ctx@claude-code-ctx"],
            },
        )
        self.assertIn(str(stage / "hooks/register.ts"), output)
        self.assertIn(str(layout.drop_in_file), output)

    def test_root_commands_and_their_order_around_the_personal_copy(self) -> None:
        self.install_personal()

        self.run_installer("--managed")

        layout = self.world.managed_layout
        root = str(layout.root_directory)
        stage = f"{root}/{self.get_root_source()}"
        manifest = str(layout.root_manifest_file)
        drop_in = str(layout.drop_in_file)
        temporary = str(layout.drop_in_directory / ".50-ctx.json.new")
        install = ["/usr/bin/install", "-d", "-o", "root", "-g", "wheel", "-m", "0755"]
        self.assertEqual(
            self.runner.root_calls,
            [
                [*install, root, f"{root}/.claude-plugin", stage],
                ["/usr/bin/tar", "-x", "-f", "-", "-C", stage],
                ["/usr/sbin/chown", "-R", "root:wheel", stage],
                ["/bin/chmod", "-R", "u=rwX,go=rX", stage],
                ["/bin/rm", "-f", f"{manifest}.new"],
                ["/usr/bin/tee", f"{manifest}.new"],
                ["/usr/sbin/chown", "-h", "root:wheel", f"{manifest}.new"],
                ["/bin/chmod", "-h", "0644", f"{manifest}.new"],
                ["/bin/mv", "-f", f"{manifest}.new", manifest],
                [
                    *install,
                    str(layout.settings_directory),
                    str(layout.drop_in_directory),
                ],
                ["/bin/rm", "-f", temporary],
                ["/usr/bin/tee", temporary],
                ["/usr/sbin/chown", "-h", "root:wheel", temporary],
                ["/bin/chmod", "-h", "0644", temporary],
                ["/bin/mv", "-f", temporary, drop_in],
            ],
        )
        events = [
            event.split()[-1] if event.startswith("sudo") else event
            for event in self.runner.events
            if not event.startswith("plugin validate")
        ]
        uninstall = "plugin uninstall ctx@claude-code-ctx --scope user --keep-data"
        removal = events.index(uninstall)
        self.assertEqual(events[removal - 1], "/bin/mv")
        self.assertEqual(
            events[removal + 1], "plugin marketplace remove claude-code-ctx"
        )
        self.assertEqual(events[removal + 2], "/usr/bin/install")

    def test_data_lost_by_the_marketplace_removal_is_restored(self) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.runner.is_data_dropped_on_remove = True

        code, output, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))
        self.assertIn("Restored", output)
        self.assertEqual(self.world.read_data(), data)

    def test_without_confirmation_nothing_changes(self) -> None:
        self.install_personal()
        self.world.terminal.is_confirming = False

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("Not confirmed", errors)
        self.assertEqual(self.runner.root_calls, [])
        self.assertEqual(len(self.world.terminal.questions), 1)
        self.assert_personal_works()

    def test_an_empty_old_version_folder_is_listed(self) -> None:
        self.run_installer("--managed")
        empty = self.world.managed_layout.root_directory / "ctx-0.9.0.abcdefgh"
        empty.mkdir()
        empty.chmod(0o755)
        self.runner = FakeRunner(self.world)

        code, output, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))
        self.assertIn(f"  {empty}/\n", output)
        self.assertFalse(empty.exists())

    def test_left_over_temporary_files_are_replaced(self) -> None:
        self.run_installer("--managed")
        layout = self.world.managed_layout
        temporaries = [
            layout.root_manifest_temporary_file,
            layout.drop_in_temporary_file,
        ]
        for path in temporaries:
            path.write_text("{")
            path.chmod(0o600)
        self.runner = FakeRunner(self.world)

        code, output, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))
        for path in temporaries:
            self.assertIn(f"  {path}\n", output)
            self.assertFalse(path.exists())

    def test_machine_without_a_personal_install(self) -> None:
        code, _, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))
        self.assert_managed_works()
        self.assertFalse((self.world.layout.data_directory / "accounts.json").exists())
        self.assertNotIn(
            "uninstall", [command[1] for command in self.runner.claude_calls]
        )

    def test_upgrade_replaces_the_root_version_only(self) -> None:
        self.install_personal()
        self.run_installer("--managed")
        old = self.get_root_source()
        # Claude Code relabels the record once the drop-in exists.
        self.world.write_records({"ctx@claude-code-ctx": [{"scope": "managed"}]})
        self.world.set_version("2.0.0")
        self.runner = FakeRunner(self.world)

        code, output, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))
        self.assertIn("ctx 2.0.0 installed", output)
        self.assertEqual(self.world.list_root_stages(), [self.get_root_source()])
        self.assertNotEqual(self.get_root_source(), old)
        self.assertEqual(
            {command[1] for command in self.runner.claude_calls}, {"validate"}
        )

    def test_tampered_root_copy_is_never_switched_to(self) -> None:
        self.install_personal()
        self.runner.is_root_copy_corrupted = True

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("not as written", errors)
        self.assertFalse(self.world.managed_layout.root_manifest_file.exists())
        self.assert_personal_works()

    def test_failure_of_each_root_step_leaves_a_working_state(self) -> None:
        for is_after in (False, True):
            for step in range(15):
                with self.subTest(step=step, is_after=is_after):
                    self.setUp()
                    self.check_failed_first_install(step, is_after, CommandError)

    def test_interrupt_puts_the_personal_copy_back(self) -> None:
        self.check_failed_first_install(9, False, KeyboardInterrupt)

    def check_failed_first_install(
        self, step: int, is_after: bool, failure: type[BaseException]
    ) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.runner.failing_root_step = step
        self.runner.is_failing_after_effect = is_after
        self.runner.root_failure = failure

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("State reached:", errors)
        command = shlex.join(
            [
                sys.executable,
                "-m",
                "ctx_installer",
                "--managed",
                *self.account_directories,
            ]
        )
        self.assertIn(f"Run again: {command}", errors)
        self.assertEqual(self.world.read_data(), data)
        # Root step 8 moves the manifest in place, step 14 the drop-in.
        if step < 8 or (step == 8 and not is_after):
            state = (
                "not active, its manifest does not name the new version, the "
                "personal copy is installed"
            )
        elif step < 14 or not is_after:
            state = (
                "not active, its manifest names the new version, the personal "
                "copy is installed"
            )
        else:
            state = "active with the new version"
        self.assertIn(f"State reached: the organization's copy is {state}.", errors)
        if step == 14 and is_after:
            self.assert_managed_works()
            self.assertIn("Restart open Claude Code sessions.", errors)
        else:
            self.assert_personal_works()
        self.check_second_run(data)

    def check_second_run(self, data: dict[str, bytes]) -> None:
        self.runner = FakeRunner(self.world)
        code, _, errors = self.run_installer("--managed")
        self.assertEqual((code, errors), (0, ""))
        self.assert_managed_works()
        self.assertEqual(self.get_user_records(), [])
        self.assertEqual(self.world.read_data(), data)
        self.assertEqual(self.world.list_root_stages(), [self.get_root_source()])

    def test_failure_of_each_root_step_of_an_upgrade(self) -> None:
        for is_after in (False, True):
            for step in range(15):
                with self.subTest(step=step, is_after=is_after):
                    self.setUp()
                    self.check_failed_upgrade(step, is_after)

    def check_failed_upgrade(self, step: int, is_after: bool) -> None:
        self.install_personal()
        self.run_installer("--managed")
        self.world.set_version("2.0.0")
        self.runner = FakeRunner(self.world)
        self.runner.failing_root_step = step
        self.runner.is_failing_after_effect = is_after

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        version = "new"
        if step < 8 or (step == 8 and not is_after):
            version = "previous"
        self.assertIn(
            f"State reached: the organization's copy is active with the {version} "
            "version.",
            errors,
        )
        self.assertNotIn("put back", errors)
        self.assert_managed_works()
        self.runner = FakeRunner(self.world)
        code, _, errors = self.run_installer("--managed")
        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(self.world.list_root_stages(), [self.get_root_source()])

    def test_failure_after_the_uninstall_puts_the_personal_copy_back(self) -> None:
        for command in (["plugin", "uninstall"], ["plugin", "marketplace", "remove"]):
            for is_after in (False, True):
                with self.subTest(command=command, is_after=is_after):
                    self.setUp()
                    self.check_failed_removal(command, is_after)

    def check_failed_removal(self, command: list[str], is_after: bool) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.runner.failing_command = command
        self.runner.is_failing_after_effect = is_after

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        # A call that failed before taking effect removed nothing to put back.
        is_removed = is_after or command[-1] == "remove"
        self.assertEqual("The personal copy is put back." in errors, is_removed)
        [copy] = self.world.list_data_copies()
        self.assertIn(str(copy), errors)
        self.assert_personal_works()
        self.assertEqual(self.world.read_data(), data)
        self.check_second_run(data)

    def test_personal_copy_that_cannot_be_put_back_is_named(self) -> None:
        self.install_personal()
        self.runner.failing_command = ["plugin", "install"]
        self.runner.failing_root_step = 9

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("could not be put back", errors)

    def test_registration_of_the_root_folder_needs_no_personal_manifest(
        self,
    ) -> None:
        self.run_installer("--managed")
        layout = self.world.managed_layout
        layout.drop_in_file.unlink()
        root = str(layout.root_directory)
        self.world.write_json(
            self.world.layout.known_file,
            {"claude-code-ctx": {"source": {"source": "directory", "path": root}}},
        )
        self.assertFalse(self.world.layout.manifest_file.exists())
        self.runner = FakeRunner(self.world)
        self.runner.failing_command = ["plugin", "marketplace", "remove"]
        self.runner.is_failing_after_effect = True

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("The claude-code-ctx registration is put back.", errors)
        self.assertNotIn("could not be put back", errors)
        known = self.world.read_json(self.world.layout.known_file)
        self.assertEqual(known["claude-code-ctx"]["source"]["path"], root)

    def test_an_interrupted_state_check_still_recovers(self) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.runner.is_data_dropped_on_remove = True
        self.runner.failing_command = ["plugin", "marketplace", "remove"]
        self.runner.is_failing_after_effect = True
        patcher = mock.patch.object(
            DropInStore,
            "is_present",
            new_callable=mock.PropertyMock,
            side_effect=KeyboardInterrupt,
        )
        self.runner.on_failure = patcher.start
        self.addCleanup(mock.patch.stopall)

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertEqual(self.world.read_data(), data)
        self.assertIn("claude failed Stop.", errors)
        self.assertIn("State reached: unknown", errors)
        self.assertIn("The personal copy is put back.", errors)
        self.assertIn("Run again:", errors)

    def test_broken_sharing_does_not_stop_putting_the_copy_back(self) -> None:
        self.install_personal()
        settings = self.world.account_b / "settings.json"

        def break_the_link() -> None:
            settings.unlink()
            settings.write_text("{}")

        self.runner.failing_command = ["plugin", "marketplace", "remove"]
        self.runner.is_failing_after_effect = True
        self.runner.on_failure = break_the_link

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("The personal copy is put back.", errors)
        self.assertIn("settings.json is not the shared", errors)
        self.assertEqual(len(self.get_user_records()), 1)

    def test_managed_record_without_a_drop_in_is_refused(self) -> None:
        self.install_personal()
        records = self.world.read_records()
        records["ctx@claude-code-ctx"].append({"scope": "managed"})
        self.world.write_records(records)

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("Unexpected ctx plugin scope", errors)
        self.assertEqual(self.runner.root_calls, [])

    def test_record_left_by_the_uninstall_stops_the_marketplace_removal(self) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.runner = RecordLeavingRunner(self.world)

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("would delete its data", errors)
        self.assertNotIn(
            ["plugin", "marketplace", "remove", "claude-code-ctx"],
            self.runner.claude_calls,
        )
        self.assertIn("The personal copy is put back.", errors)
        self.assertEqual(self.world.read_data(), data)

    def test_another_plugin_of_the_marketplace_stops_before_any_change(self) -> None:
        self.install_personal()
        records = self.world.read_records()
        records["other@claude-code-ctx"] = [{"scope": "user"}]
        self.world.write_records(records)

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("other@claude-code-ctx", errors)
        self.assertEqual(self.runner.root_calls, [])

    def test_plain_command_refuses_while_the_drop_in_exists(self) -> None:
        self.run_installer("--managed")
        self.runner = FakeRunner(self.world)

        code, _, errors = self.run_installer()

        self.assertEqual(code, 1)
        self.assertIn(str(self.world.managed_layout.drop_in_file), errors)
        self.assertIn("--unmanaged", errors)
        self.assertEqual(self.runner.git_calls, [])
        self.assertEqual(self.runner.claude_calls, [])

    def test_both_flags_are_a_usage_error(self) -> None:
        code, _, errors = self.run_installer("--managed", "--unmanaged")

        self.assertEqual(code, 2)
        self.assertIn("not both", errors)

    def test_data_with_a_link_is_refused(self) -> None:
        self.install_personal()
        (self.world.layout.data_directory / "link").symlink_to(Path("/etc/hosts"))

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("holds a link", errors)
        self.assertEqual(self.runner.root_calls, [])

    def test_only_what_was_there_is_put_back(self) -> None:
        for held, restored, message in [
            ("registration", "marketplace", "registration is put back"),
            ("record", "install", "The personal copy is put back."),
        ]:
            with self.subTest(held=held):
                self.setUp()
                self.install_personal()
                if held == "registration":
                    self.world.write_records({})
                else:
                    self.world.write_json(self.world.layout.known_file, {})
                self.runner.failing_root_step = 9

                code, _, errors = self.run_installer("--managed")

                self.assertEqual(code, 1)
                self.assertIn(message, errors)
                changes = [
                    command[1]
                    for command in self.runner.claude_calls
                    if command[1] == "install" or command[1:3] == ["marketplace", "add"]
                ]
                self.assertEqual(changes, [restored])

    def test_missing_personal_manifest_is_said(self) -> None:
        self.install_personal()
        self.world.layout.manifest_file.unlink()
        self.runner.failing_root_step = 9

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("removed and could not be put back: there is no", errors)
        self.assertIn(str(self.world.layout.manifest_file), errors)

    def test_second_interrupt_while_the_personal_copy_is_put_back(self) -> None:
        self.install_personal()
        self.runner.failing_root_step = 9
        self.runner.root_failure = KeyboardInterrupt
        self.runner.interrupting_command = ["plugin", "install"]

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("Interrupted. Stop.", errors)
        self.assertIn("could not be put back (interrupted)", errors)
        self.assertIn("Run again:", errors)
        [copy] = self.world.list_data_copies()
        self.assertIn(str(copy), errors)

    def test_second_interrupt_while_the_data_is_restored(self) -> None:
        self.install_personal()
        data = self.world.read_data()
        self.runner.is_data_dropped_on_remove = True

        with mock.patch.object(
            DataGuard, "_restore_file", side_effect=KeyboardInterrupt
        ):
            code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("could not be restored (interrupted)", errors)
        self.assertIn("The personal copy is put back.", errors)
        self.assertIn("Run again:", errors)
        [copy] = self.world.list_data_copies()
        self.assertIn("pending", copy.name)
        self.assertIn(str(copy), errors)
        self.check_second_run(data)

    def test_user_record_on_an_upgrade_is_told_before_the_confirmation(self) -> None:
        self.run_installer("--managed")
        self.world.write_records(
            {"ctx@claude-code-ctx": [{"scope": "managed"}, {"scope": "user"}]}
        )
        self.runner = FakeRunner(self.world)
        self.world.terminal.questions.clear()

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1)
        self.assertIn("A user-scope ctx@claude-code-ctx is recorded", errors)
        self.assertEqual(self.world.terminal.questions, [])
        self.assertEqual(self.runner.root_calls, [])

    def test_an_existing_accounts_file_is_left_as_it_is(self) -> None:
        for content in [ManagedCase.ACCOUNTS_DATA, b"not json"]:
            with self.subTest(content=content):
                self.setUp()
                accounts = self.world.layout.data_directory / "accounts.json"
                accounts.parent.mkdir(parents=True)
                accounts.write_bytes(content)

                for flags in ([], ["--managed"], ["--managed"]):
                    code, _, errors = self.run_installer(*flags)

                    self.assertEqual((code, errors), (0, ""))
                    self.assertEqual(accounts.read_bytes(), content)
                    # Claude Code relabels the record once the drop-in exists.
                    if flags:
                        self.world.write_records(
                            {"ctx@claude-code-ctx": [{"scope": "managed"}]}
                        )


if __name__ == "__main__":
    unittest.main()
