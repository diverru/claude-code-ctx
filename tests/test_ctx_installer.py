import unittest
from pathlib import Path
from unittest import mock

from ctx_installer.manifest_store import ManifestStore
from tests.ctx_installer_world import FakeRunner, InstallWorld


class TestContextInstaller(unittest.TestCase):
    def setUp(self) -> None:
        self.world = InstallWorld()
        self.addCleanup(self.world.cleanup)
        self.runner = FakeRunner(self.world)
        self.account_directories = [
            str(self.world.account_a),
            str(self.world.account_b),
        ]

    def install(self) -> tuple[int, str, str]:
        return self.world.run(self.account_directories, self.runner)

    def read_manifest_source(self) -> str:
        manifest = self.world.read_json(self.world.layout.manifest_file)
        return manifest["plugins"][0]["source"]

    def test_fresh_install(self) -> None:
        code, output, errors = self.install()

        self.assertEqual((code, errors), (0, ""))
        self.assertIn("ctx 1.2.3 installed from 0123456.", output)
        self.assertIn(
            f"Accounts:\n  {self.world.account_a}\n  {self.world.account_b}\n",
            output,
        )
        self.assertFalse((self.world.layout.data_directory / "accounts.json").exists())
        stage_name = self.read_manifest_source()[2:]
        self.assertEqual(self.world.list_stages(), [stage_name])
        self.assertTrue(
            (
                self.world.layout.marketplace_directory
                / (stage_name + ".ctx-installer")
            ).is_file()
        )
        self.assertIn(
            [
                "plugin",
                "marketplace",
                "add",
                str(self.world.layout.marketplace_directory),
                "--scope",
                "user",
            ],
            self.runner.claude_calls,
        )
        self.assertEqual(
            {
                environment["CLAUDE_CONFIG_DIR"]
                for environment in self.runner.claude_environments
            },
            {str(self.world.account_a)},
        )

    def test_upgrade_removes_only_the_previous_marked_stage(self) -> None:
        self.install()
        previous = self.read_manifest_source()[2:]
        unmarked = self.world.layout.marketplace_directory / "ctx-0.0.1.abcd1234"
        unmarked.mkdir()
        unrelated = self.world.layout.marketplace_directory / "notes"
        unrelated.mkdir()
        self.world.set_version("1.2.4")

        code, _, errors = self.install()

        self.assertEqual((code, errors), (0, ""))
        current = self.read_manifest_source()[2:]
        self.assertNotEqual(current, previous)
        self.assertEqual(
            self.world.list_stages(), sorted([current, "ctx-0.0.1.abcd1234"])
        )
        self.assertTrue(unrelated.is_dir())
        self.assertIn(
            [
                "plugin",
                "uninstall",
                "ctx@claude-code-ctx",
                "--scope",
                "user",
                "--keep-data",
            ],
            self.runner.claude_calls,
        )
        self.assertIn(
            ["plugin", "marketplace", "update", "claude-code-ctx"],
            self.runner.claude_calls,
        )
        self.assertFalse(
            (
                self.world.layout.marketplace_directory / (previous + ".ctx-installer")
            ).exists()
        )

    def test_previous_stage_without_marker_is_kept(self) -> None:
        self.install()
        previous = self.read_manifest_source()[2:]
        marketplace = self.world.layout.marketplace_directory
        (marketplace / (previous + ".ctx-installer")).unlink()
        self.world.set_version("1.2.4")

        code, _, _ = self.install()

        self.assertEqual(code, 0)
        self.assertTrue((marketplace / previous).is_dir())

    def test_content_mismatch_stops_and_keeps_the_named_stage(self) -> None:
        self.runner.is_install_corrupted = True

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("differs from commit 0123456", errors)
        self.assertEqual(self.world.list_stages(), [self.read_manifest_source()[2:]])

    def test_a_hundred_accounts_are_installed_and_upgraded(self) -> None:
        directories = [
            str(self.world.make_account(f"account-{number:03}"))
            for number in range(100)
        ]
        listing = "".join(f"  {directory}\n" for directory in directories)
        for version in ["1.2.3", "1.2.4"]:
            with self.subTest(version=version):
                self.world.set_version(version)

                code, output, errors = self.world.run(directories, self.runner)

                self.assertEqual((code, errors), (0, ""))
                self.assertIn(f"Accounts:\n{listing}ctx {version} installed", output)

    def test_a_symlinked_account_directory_is_accepted(self) -> None:
        for flags in ([], ["--managed"]):
            with self.subTest(flags=flags):
                self.setUp()
                link = self.world.root / "link-a"
                link.symlink_to(self.world.account_a)

                code, output, errors = self.world.run(
                    [*flags, str(link), str(self.world.account_b)], self.runner
                )

                self.assertEqual((code, errors), (0, ""))
                self.assertIn(f"Accounts:\n  {link}\n", output)
                self.assertEqual(
                    {
                        environment["CLAUDE_CONFIG_DIR"]
                        for environment in self.runner.claude_environments
                    },
                    {str(link)},
                )

    def test_duplicate_directory_is_rejected(self) -> None:
        account = str(self.world.account_a)
        link = self.world.root / "link-a"
        link.symlink_to(account)
        for second in [account, f"{account}/", str(link)]:
            with self.subTest(second=second):
                code, _, errors = self.world.run([account, second], self.runner)

                self.assertEqual(code, 2)
                self.assertIn("Directory given twice", errors)
                self.assertEqual(self.runner.git_calls, [])

    def test_a_profile_assignment_is_rejected(self) -> None:
        code, _, errors = self.world.run([f"a={self.world.account_a}"], self.runner)

        self.assertEqual(code, 2)
        self.assertIn("Usage:", errors)
        self.assertEqual(self.runner.git_calls, [])

    def test_null_plugins_in_installed_index_is_rejected(self) -> None:
        self.world.write_json(
            self.world.layout.installed_file, {"version": 2, "plugins": None}
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("installed_plugins.json", errors)
        self.assertEqual(self.runner.claude_calls, [])

    def test_array_known_marketplaces_is_rejected(self) -> None:
        self.world.write_json(self.world.layout.known_file, [])

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("known_marketplaces.json", errors)

    def test_other_own_name_marketplace_is_rejected(self) -> None:
        self.world.write_json(
            self.world.layout.known_file,
            {
                "claude-code-ctx": {
                    "source": {"source": "directory", "path": "/elsewhere"}
                }
            },
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("Different claude-code-ctx marketplace: /elsewhere.", errors)

    def test_foreign_manifest_is_rejected(self) -> None:
        self.world.write_json(
            self.world.layout.manifest_file, {"name": "other", "plugins": []}
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("not the ctx-only claude-code-ctx manifest", errors)

    def test_failed_validation_before_manifest_removes_the_stage(self) -> None:
        self.runner.failing_command = ["plugin", "validate"]

        code, _, _ = self.install()

        self.assertEqual(code, 1)
        self.assertEqual(self.world.list_stages(), [])
        self.assertFalse(self.world.layout.manifest_file.exists())

    def test_failed_validation_keeps_the_previous_stage(self) -> None:
        self.install()
        previous = self.read_manifest_source()
        self.runner.failing_command = ["plugin", "validate"]
        self.world.set_version("1.2.4")

        code, _, _ = self.install()

        self.assertEqual(code, 1)
        self.assertEqual(self.read_manifest_source(), previous)
        self.assertEqual(self.world.list_stages(), [previous[2:]])

    def test_a_failure_before_the_install_rolls_the_preparation_back(self) -> None:
        for command in (
            ["plugin", "uninstall"],
            ["plugin", "marketplace", "update"],
            ["plugin", "install"],
        ):
            with self.subTest(command=command):
                self.setUp()
                self.install()
                manifest = self.world.layout.manifest_file.read_text()
                stages = self.world.list_stages()
                self.world.set_version("1.2.4")
                self.runner.failing_command = command

                code, _, _ = self.install()

                self.assertEqual(code, 1)
                self.assertEqual(self.world.layout.manifest_file.read_text(), manifest)
                self.assertEqual(self.world.list_stages(), stages)
                self.runner.failing_command = None
                code, _, errors = self.install()
                self.assertEqual((code, errors), (0, ""))
                current = self.read_manifest_source()[2:]
                self.assertEqual(self.world.list_stages(), [current])
                marketplace = self.world.layout.marketplace_directory
                markers = [p.name for p in marketplace.glob("*.ctx-installer")]
                self.assertEqual(markers, [current + ".ctx-installer"])

    def test_a_link_check_that_fails_after_the_install_keeps_the_stage(self) -> None:
        self.install()
        previous = self.read_manifest_source()
        self.world.set_version("1.2.4")
        settings = self.world.account_b / "settings.json"

        def break_the_link(command: list[str]) -> None:
            if command[:2] == ["plugin", "install"]:
                settings.unlink()
                settings.write_text("{}")

        self.runner.on_command = break_the_link

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("settings.json is not the shared", errors)
        current = self.read_manifest_source()
        self.assertNotEqual(current, previous)
        self.assertIn(current[2:], self.world.list_stages())

    def test_a_failure_before_the_switch_does_not_rewrite_the_manifest(self) -> None:
        self.install()
        inode = self.world.layout.manifest_file.stat().st_ino
        self.world.set_version("1.2.4")
        self.runner.failing_command = ["plugin", "validate"]

        with mock.patch.object(ManifestStore, "restore") as restore:
            code, _, _ = self.install()

        self.assertEqual(code, 1)
        restore.assert_not_called()
        self.assertEqual(self.world.layout.manifest_file.stat().st_ino, inode)

    def test_a_restore_that_fails_keeps_the_first_error_and_cleans_up(self) -> None:
        self.install()
        stages = self.world.list_stages()
        self.world.set_version("1.2.4")
        self.runner.failing_command = ["plugin", "install"]
        restore = ManifestStore.restore

        def restore_then_fail(store: ManifestStore, text: str | None) -> None:
            restore(store, text)
            raise OSError("late")

        with mock.patch.object(
            ManifestStore, "restore", autospec=True, side_effect=restore_then_fail
        ):
            code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("Cannot restore the marketplace manifest: late", errors)
        self.assertIn("claude failed", errors.splitlines()[-1])
        self.assertEqual(self.world.list_stages(), stages)

    def test_a_manifest_that_fails_validation_is_taken_back(self) -> None:
        self.install()
        manifest = self.world.layout.manifest_file.read_text()
        records = self.world.read_records()
        self.world.set_version("1.2.4")
        marketplace = str(self.world.layout.marketplace_directory)
        self.runner = FakeRunner(self.world)
        self.runner.failing_command = ["plugin", "validate", marketplace]

        code, _, _ = self.install()

        self.assertEqual(code, 1)
        self.assertEqual(self.world.layout.manifest_file.read_text(), manifest)
        self.assertEqual(len(self.world.list_stages()), 1)
        self.assertEqual(self.world.read_records(), records)

    def test_failed_install_after_manifest_keeps_the_stage(self) -> None:
        self.runner.failing_command = ["plugin", "install"]

        code, _, _ = self.install()

        self.assertEqual(code, 1)
        stage_name = self.read_manifest_source()[2:]
        self.assertEqual(self.world.list_stages(), [stage_name])

    def test_account_not_sharing_settings_stops(self) -> None:
        settings = Path(self.world.account_b / "settings.json")
        settings.unlink()
        settings.write_text("{}")

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("settings.json is not the shared", errors)
        self.assertEqual(self.world.list_stages(), [])
        self.assertEqual(self.runner.claude_calls, [])

    def test_unexpected_plugin_name_stops(self) -> None:
        self.world.plugin_files[".claude-plugin/plugin.json"] = (
            '{"name": "other", "version": "1.0.0"}'
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("Unexpected plugin name: other.", errors)

    def test_missing_plugin_manifest_on_main_stops(self) -> None:
        self.world.has_plugin_manifest = False

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("origin/main has no", errors)

    def fail_install_after_breaking_the_manifest(self, text: str) -> None:
        self.runner.failing_command = ["plugin", "install"]
        self.runner.on_failure = lambda: self.world.layout.manifest_file.write_text(
            text
        )

    def test_unreadable_manifest_at_exit_keeps_the_stage(self) -> None:
        self.fail_install_after_breaking_the_manifest("not json")

        code, _, _ = self.install()

        self.assertEqual(code, 1)
        self.assertEqual(len(self.world.list_stages()), 1)

    def test_wrong_shape_manifest_at_exit_keeps_the_stage(self) -> None:
        self.fail_install_after_breaking_the_manifest('{"name": "other"}')

        code, _, _ = self.install()

        self.assertEqual(code, 1)
        self.assertEqual(len(self.world.list_stages()), 1)

    def test_symlinked_marketplace_directory_is_refused(self) -> None:
        elsewhere = self.world.root / "elsewhere"
        elsewhere.mkdir()
        marketplace = self.world.layout.marketplace_directory
        marketplace.parent.mkdir(parents=True)
        marketplace.symlink_to(elsewhere)

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("Marketplace or data path is a link.", errors)
        self.assertEqual(list(elsewhere.iterdir()), [])
        self.assertEqual(self.runner.claude_calls, [])

    def test_symlinked_previous_stage_is_not_removed(self) -> None:
        self.install()
        previous = (
            self.world.layout.marketplace_directory / self.read_manifest_source()[2:]
        )
        target = self.world.root / "target"
        previous.rename(target)
        previous.symlink_to(target)
        self.world.set_version("1.2.4")

        code, _, _ = self.install()

        self.assertEqual(code, 0)
        self.assertTrue(previous.is_symlink())
        self.assertTrue((target / "README.md").is_file())

    def test_relative_claude_is_launched_by_its_absolute_path(self) -> None:
        code, _, _ = self.world.run(
            [*self.account_directories, "--claude", "./bin/claude"], self.runner, {}
        )

        self.assertEqual(code, 0)
        self.assertEqual(set(self.runner.claude_paths), {str(self.world.claude)})

    def test_claude_directory_stops(self) -> None:
        code, _, errors = self.world.run(
            [*self.account_directories, "--claude", str(self.world.home)], self.runner
        )

        self.assertEqual(code, 1)
        self.assertIn("Claude binary is not executable", errors)

    def test_non_finite_index_stops_before_any_change(self) -> None:
        for text in ['{"x": 1e999}', '{"x": NaN}', '{"x": -Infinity}']:
            with self.subTest(text=text):
                self.world.layout.known_file.write_text(text)

                code, _, errors = self.install()

                self.assertEqual(code, 1)
                self.assertIn("known_marketplaces.json", errors)
                self.assertIn("finite JSON value", errors)
                self.assertNotIn("Traceback", errors)
                self.assertTrue(errors.endswith("Stop.\n"))
                self.assertEqual(self.runner.claude_calls, [])
                self.assertEqual(self.world.list_stages(), [])
                self.assertEqual(self.world.layout.known_file.read_text(), text)

    def test_two_entries_in_installed_index_stop_the_install(self) -> None:
        self.world.write_json(
            self.world.layout.installed_file,
            {
                "version": 2,
                "plugins": {
                    "ctx@claude-code-ctx": [{"scope": "user"}, {"scope": "project"}]
                },
            },
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("Unexpected ctx plugin scope.", errors)
        self.assertEqual(self.runner.claude_calls, [])

    def test_unsafe_plugin_version_is_rejected(self) -> None:
        self.world.plugin_files[".claude-plugin/plugin.json"] = (
            '{"name": "ctx", "version": "../evil"}'
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("unexpected shape: version", errors)
        self.assertEqual(self.world.list_stages(), [])

    def test_invalid_utf8_plugin_manifest_has_no_traceback(self) -> None:
        self.world.raw_plugin_manifest = b'{"name": "ctx", "version": "\xff"}'

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("not UTF-8 text", errors)
        self.assertNotIn("Traceback", errors)

    def test_ctx_not_enabled_in_settings_stops(self) -> None:
        for enabled in [{}, {"ctx@claude-code-ctx": False}, {"ctx@claude-code-ctx": 1}]:
            with self.subTest(enabled=enabled):
                world = InstallWorld()
                self.addCleanup(world.cleanup)
                runner = FakeRunner(world)
                runner.enabled_plugins = enabled

                code, _, errors = world.run(
                    [str(world.account_a), str(world.account_b)], runner
                )

                self.assertEqual(code, 1)
                self.assertIn(
                    "ctx@claude-code-ctx is not enabled in settings.json", errors
                )

    def test_snake_case_settings_key_is_not_the_alias(self) -> None:
        self.runner.settings_key = "enabled_plugins"

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("is not enabled in settings.json", errors)

    def test_empty_install_path_stops(self) -> None:
        self.runner.recorded_install_path = ""

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("has no installPath", errors)

    def test_non_directory_marketplace_source_is_rejected(self) -> None:
        for entry in [{"source": {"source": "github", "repo": "x/y"}}, "text"]:
            with self.subTest(entry=entry):
                self.world.write_json(
                    self.world.layout.known_file, {"claude-code-ctx": entry}
                )

                code, _, errors = self.install()

                self.assertEqual(code, 1)
                self.assertIn("Unexpected claude-code-ctx source.", errors)
                self.assertEqual(self.runner.claude_calls, [])

    def test_installed_index_of_another_schema_version_is_rejected(self) -> None:
        self.world.write_json(
            self.world.layout.installed_file, {"version": 1, "plugins": {}}
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("installed_plugins.json has an unexpected shape", errors)

    def test_installed_release_of_another_version_is_rejected(self) -> None:
        self.runner.recorded_version = "9.9.9"

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("no user-scope ctx@claude-code-ctx 1.2.3", errors)

    def test_non_user_scope_in_installed_index_is_rejected(self) -> None:
        self.world.write_json(
            self.world.layout.installed_file,
            {"version": 2, "plugins": {"ctx@claude-code-ctx": [{"scope": "project"}]}},
        )

        code, _, errors = self.install()

        self.assertEqual(code, 1)
        self.assertIn("Unexpected ctx plugin scope.", errors)
        self.assertEqual(self.runner.claude_calls, [])

    def test_not_executable_claude_stops(self) -> None:
        self.world.claude.chmod(0o644)

        code, _, errors = self.world.run(
            [*self.account_directories, "--claude", str(self.world.claude)], self.runner
        )

        self.assertEqual(code, 1)
        self.assertIn("Claude binary is not executable", errors)


if __name__ == "__main__":
    unittest.main()
