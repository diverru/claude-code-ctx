import io
import json
import shutil
import tarfile
import unittest
from dataclasses import replace
from pathlib import Path

from ctx_installer.errors import InstallerError
from ctx_installer.root_archive import RootArchive
from tests.ctx_installer_managed_case import ManagedCase
from tests.ctx_installer_world import FakeRunner

MODES: list[list[str]] = [[], ["--managed"], ["--unmanaged"]]


class TestManagedRefusals(ManagedCase):
    def assert_refused(self, reason: str) -> None:
        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1, errors)
        self.assertIn(reason, errors)
        self.assertEqual(self.runner.root_calls, [])
        self.assertEqual(self.world.terminal.questions, [])

    def assert_accepted(self) -> None:
        code, _, errors = self.run_installer("--managed")

        self.assertEqual((code, errors), (0, ""))

    def write_policy(self, name: str, text: str) -> None:
        directory = self.world.managed_layout.drop_in_directory
        directory.mkdir(parents=True, exist_ok=True)
        for path in (directory.parent, directory):
            path.chmod(0o755)
        target = directory / name
        if name == "managed-settings.json":
            target = self.world.managed_layout.settings_file
        target.write_text(text)
        target.chmod(0o644)

    def test_server_managed_settings_of_any_account(self) -> None:
        for text, reason in [
            ('{"model": "x"}', "server-managed settings"),
            ("{", "not exactly one finite JSON value"),
            ("[]", "unexpected shape"),
        ]:
            with self.subTest(text=text):
                (self.world.account_b / "remote-settings.json").write_text(text)
                self.assert_refused(reason)

    def test_unreadable_server_managed_settings(self) -> None:
        (self.world.account_b / "remote-settings.json").mkdir()
        self.assert_refused("Cannot read")

    def test_empty_server_managed_settings_pass(self) -> None:
        (self.world.account_a / "remote-settings.json").write_text("{}")
        self.assert_accepted()

    def test_policy_of_others_that_touches_the_mod(self) -> None:
        policies = [
            ({"prependPlugins": []}, "sets prependPlugins"),
            ({"prependPlugins": ["x@y"]}, "sets prependPlugins"),
            ({"appendPlugins": ["ctx@elsewhere"]}, "ctx@elsewhere"),
            (
                {"enabledPlugins": {"other@claude-code-ctx": False}},
                "other@claude-code-ctx",
            ),
            ({"extraKnownMarketplaces": {"Claude-Code-Ctx": {}}}, "Claude-Code-Ctx"),
        ]
        for name in ("managed-settings.json", "10-other.json"):
            for policy, reason in policies:
                with self.subTest(name=name, policy=policy):
                    self.setUp()
                    self.write_policy(name, json.dumps(policy))
                    self.assert_refused(reason)

    def test_unrelated_policy_passes(self) -> None:
        policy = {
            "model": "x",
            "enabledPlugins": {"other@tools": True},
            "appendPlugins": ["other@tools"],
        }
        self.write_policy("managed-settings.json", json.dumps(policy))
        self.write_policy(".hidden.json", '{"prependPlugins": []}')
        self.write_policy("notes.txt", '{"prependPlugins": []}')
        self.assert_accepted()

    def test_broken_policy_file(self) -> None:
        self.write_policy("10-other.json", "{")
        self.assert_refused("not exactly one finite JSON value")

    def test_our_file_of_another_shape(self) -> None:
        for text in ["[1]", '{"enabledPlugins": {"ctx@claude-code-ctx": 1}}']:
            with self.subTest(text=text):
                self.write_policy("50-ctx.json", text)
                self.assert_refused("not a file this installer writes")

    def test_link_on_the_way(self) -> None:
        elsewhere = self.world.root / "elsewhere"
        elsewhere.mkdir()
        for path in (
            self.world.managed_layout.settings_directory,
            self.world.managed_layout.root_directory,
        ):
            with self.subTest(path=path):
                path.symlink_to(elsewhere)
                self.assert_refused(f"{path} is a link")
                path.unlink()

    def test_path_writable_by_others(self) -> None:
        support = self.world.managed_layout.root_directory.parent
        support.chmod(0o775)
        self.assert_refused("writable by someone other than root")

    def test_path_of_another_owner(self) -> None:
        layout = self.world.managed_layout
        self.world.managed_layout = replace(layout, owner_id=layout.owner_id + 1)
        self.assert_refused("writable by someone other than root")

    def test_access_list_that_grants_writing(self) -> None:
        support = str(self.world.managed_layout.root_directory.parent)
        self.runner.access_lists[support] = " 0: user:x allow add_file,search\n"
        self.assert_refused("writable by someone other than root")

    def test_access_list_that_only_denies_or_reads(self) -> None:
        support = str(self.world.managed_layout.root_directory.parent)
        self.runner.access_lists[support] = (
            " 0: group:everyone deny delete\n 1: user:x allow list,search\n"
        )
        self.assert_accepted()

    def test_something_else_in_the_root_folder(self) -> None:
        root = self.world.managed_layout.root_directory
        (root / ".claude-plugin").mkdir(parents=True)
        for path in (root, root / ".claude-plugin"):
            path.chmod(0o755)
        for name in ("notes.txt", ".claude-plugin/other.json"):
            with self.subTest(name=name):
                (root / name).write_text("{}")
                (root / name).chmod(0o644)
                self.assert_refused("not of this installer")
                (root / name).unlink()

    def test_foreign_root_manifest(self) -> None:
        manifest = self.world.managed_layout.root_manifest_file
        manifest.parent.mkdir(parents=True)
        for path in (manifest.parent.parent, manifest.parent):
            path.chmod(0o755)
        manifest.write_text('{"name": "other"}')
        manifest.chmod(0o644)
        self.assert_refused("unexpected shape")

    def write_root_folder(self, manifest: str | None) -> Path:
        layout = self.world.managed_layout
        stage = layout.root_directory / "ctx-0.9.0.abcdefgh"
        folders = [layout.root_directory, layout.root_manifest_file.parent, stage]
        for folder in folders:
            folder.mkdir()
            folder.chmod(0o755)
        if manifest is not None:
            layout.root_manifest_file.write_text(manifest)
            layout.root_manifest_file.chmod(0o644)
        return stage

    def test_manifest_that_names_no_version_of_ours(self) -> None:
        for source in ['"./other"', '{"source": "github"}']:
            with self.subTest(source=source):
                self.setUp()
                self.write_root_folder(
                    '{"name": "claude-code-ctx", "owner": {"name": "local"}, "plugins": '
                    f'[{{"name": "ctx", "source": {source}, "description": "x"}}]}}'
                )
                self.assert_refused("does not name a version of this installer")

    def test_interrupted_install_without_a_manifest_passes(self) -> None:
        stage = self.write_root_folder(None)

        self.assert_accepted()

        self.assertFalse(stage.exists())


class TestUnseenPaths(ManagedCase):
    """What cannot be looked at refuses; only a missing entry counts as absent."""

    def make_settings_folders(self) -> None:
        layout = self.world.managed_layout
        layout.drop_in_directory.mkdir(parents=True)
        for path in (layout.settings_directory, layout.drop_in_directory):
            path.chmod(0o755)

    def assert_every_mode_stops(self, reason: str, modes: list[list[str]]) -> None:
        for mode in modes:
            with self.subTest(mode=mode):
                self.runner = FakeRunner(self.world)

                code, _, errors = self.run_installer(*mode)

                self.assertEqual(code, 1, errors)
                self.assertIn(reason, errors)
                self.assertEqual(self.runner.root_calls, [])
                changes = []
                for command in self.runner.claude_calls:
                    if command[1] != "validate":
                        changes.append(command)
                self.assertEqual(changes, [])

    def lock(self, path: Path, mode: int) -> None:
        path.chmod(mode)
        self.addCleanup(path.chmod, 0o755)

    def test_folder_that_cannot_be_read(self) -> None:
        for folder in ("settings_directory", "drop_in_directory"):
            with self.subTest(folder=folder):
                self.setUp()
                self.make_settings_folders()
                path = getattr(self.world.managed_layout, folder)
                self.lock(path, 0o000)
                self.assert_every_mode_stops(str(path), MODES)

    def test_folder_that_can_be_entered_but_not_listed(self) -> None:
        self.make_settings_folders()
        directory = self.world.managed_layout.drop_in_directory
        self.lock(directory, 0o111)
        self.assert_every_mode_stops("is not a folder that can be listed", MODES)

    def test_file_where_a_folder_is_expected(self) -> None:
        for name in ("settings_directory", "drop_in_directory"):
            with self.subTest(name=name):
                self.setUp()
                path = getattr(self.world.managed_layout, name)
                path.parent.mkdir(exist_ok=True)
                path.parent.chmod(0o755)
                path.write_text("")
                path.chmod(0o644)
                self.assert_every_mode_stops("Stop.", MODES)

    def test_manifest_folder_that_is_a_file(self) -> None:
        root = self.world.managed_layout.root_directory
        root.mkdir()
        root.chmod(0o755)
        (root / ".claude-plugin").write_text("")
        (root / ".claude-plugin").chmod(0o644)

        self.assert_every_mode_stops(
            "is not a folder that can be listed", [["--managed"], ["--unmanaged"]]
        )

    def test_paths_are_checked_before_policy_files_are_read(self) -> None:
        elsewhere = self.world.root / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / "managed-settings.json").write_text("{")
        layout = self.world.managed_layout
        layout.settings_directory.symlink_to(elsewhere)

        self.assert_every_mode_stops("is a link", [["--managed"]])

    def test_temporary_file_that_is_not_a_plain_file_of_root(self) -> None:
        for kind, reason in [
            ("link", "is a link"),
            ("folder", "is not a plain file"),
            ("writable", "writable by someone other than root"),
        ]:
            for name in ("drop_in_temporary_file", "root_manifest_temporary_file"):
                with self.subTest(kind=kind, name=name):
                    self.setUp()
                    self.check_temporary_file(kind, name, reason)

    def check_temporary_file(self, kind: str, name: str, reason: str) -> None:
        self.run_installer("--managed")
        path = getattr(self.world.managed_layout, name)
        if kind == "link":
            path.symlink_to(self.world.root / "target")
        elif kind == "folder":
            path.mkdir()
            path.chmod(0o755)
        else:
            path.write_text("")
            path.chmod(0o666)

        self.assert_every_mode_stops(reason, [["--managed"], ["--unmanaged"]])
        self.assertFalse((self.world.root / "target").exists())

    def test_plugin_data_that_cannot_be_copied(self) -> None:
        for kind, reason in [
            ("file", "is not a folder"),
            ("folder", "Permission denied"),
            ("unreadable", "unreadable file"),
        ]:
            with self.subTest(kind=kind):
                self.setUp()
                self.check_plugin_data(kind, reason)

    def check_plugin_data(self, kind: str, reason: str) -> None:
        self.install_personal()
        data = self.world.layout.data_directory
        if kind == "file":
            shutil.rmtree(data)
            data.write_text("")
        elif kind == "folder":
            self.lock(data / "ledger", 0o000)
        else:
            self.lock(data / "ledger/session.jsonl", 0o000)
        self.runner = FakeRunner(self.world)

        code, _, errors = self.run_installer("--managed")

        self.assertEqual(code, 1, errors)
        self.assertIn(reason, errors)
        self.assertEqual(self.runner.root_calls, [])


class TestRootArchive(unittest.TestCase):
    def test_a_link_in_the_commit_is_refused(self) -> None:
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as tar:
            link = tarfile.TarInfo("hooks/link")
            link.type = tarfile.SYMTYPE
            link.linkname = "/etc/hosts"
            tar.addfile(link)

        with self.assertRaises(InstallerError):
            RootArchive.from_git_archive(buffer.getvalue())


if __name__ == "__main__":
    unittest.main()
