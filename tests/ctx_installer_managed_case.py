"""A world with a personal install, shared by the managed and unmanaged tests."""

import json
import unittest

from tests.ctx_installer_world import FakeRunner, InstallWorld


class RecordLeavingRunner(FakeRunner):
    def _uninstall(self, command: list[str]) -> None:
        super()._uninstall(command)
        self.world.write_records({"ctx@claude-code-ctx": [{"scope": "managed"}]})


class RecordReturningRunner(FakeRunner):
    def _install(self, command: list[str]) -> None:
        super()._install(command)
        records = self.world.read_records()
        records["ctx@claude-code-ctx"].append({"scope": "managed"})
        self.world.write_records(records)


class ManagedCase(unittest.TestCase):
    LEDGER = b'{"run": 1}\n{"run": 2}\n'

    def setUp(self) -> None:
        self.world = InstallWorld()
        self.addCleanup(self.world.cleanup)
        self.assignments = [f"a={self.world.account_a}", f"b={self.world.account_b}"]
        self.runner = FakeRunner(self.world)

    def install_personal(self) -> None:
        code, _, errors = self.world.run(self.assignments, FakeRunner(self.world))
        self.assertEqual((code, errors), (0, ""))
        ledger = self.world.layout.data_directory / "ledger/session.jsonl"
        ledger.parent.mkdir()
        ledger.write_bytes(ManagedCase.LEDGER)

    def run_installer(self, *flags: str) -> tuple[int, str, str]:
        return self.world.run([*flags, *self.assignments], self.runner)

    def get_user_records(self) -> list[dict[str, str]]:
        records = self.world.read_records().get("ctx@claude-code-ctx", [])
        return [entry for entry in records if entry["scope"] == "user"]

    def get_root_source(self) -> str:
        manifest = self.world.read_json(self.world.managed_layout.root_manifest_file)
        return manifest["plugins"][0]["source"][2:]

    def assert_personal_works(self) -> None:
        self.assertFalse(self.world.managed_layout.drop_in_file.exists())
        self.assertEqual(len(self.get_user_records()), 1)
        known = self.world.read_json(self.world.layout.known_file)
        self.assertEqual(
            known["claude-code-ctx"]["source"]["path"],
            str(self.world.layout.marketplace_directory),
        )

    def assert_managed_works(self) -> None:
        layout = self.world.managed_layout
        drop_in = json.loads(layout.drop_in_file.read_text())
        self.assertEqual(drop_in["enabledPlugins"], {"ctx@claude-code-ctx": True})
        stage = layout.root_directory / self.get_root_source()
        self.assertEqual((stage / "hooks/register.ts").read_text(), "register")
