import contextlib
import io
import shlex
import sys
import unittest
from pathlib import Path
from unittest import mock

from ctx_installer.data_guard import DataGuard
from ctx_installer.errors import InstallerError
from tests.ctx_installer_managed_case import ManagedCase
from tests.ctx_installer_world import FakeRunner, ProcessDeath

MODES: list[list[str]] = [[], ["--managed"], ["--unmanaged"]]


class DeadRunCase(ManagedCase):
    """The process dies between the marketplace removal and the restore."""

    def die_in(self, flag: str) -> dict[str, bytes]:
        self.install_personal()
        if flag == "--unmanaged":
            self.run_installer("--managed")
            self.world.write_records({"ctx@claude-code-ctx": [{"scope": "managed"}]})
            root = str(self.world.managed_layout.root_directory)
            self.world.write_json(
                self.world.layout.known_file,
                {"claude-code-ctx": {"source": {"source": "directory", "path": root}}},
            )
        data = self.world.read_data()
        self.runner = FakeRunner(self.world)
        self.runner.is_data_dropped_on_remove = True
        self.runner.dying_command = ["plugin", "marketplace", "remove"]
        with self.assertRaises(ProcessDeath):
            self.run_installer(flag)
        self.assertEqual(self.world.read_data(), {})
        [copy] = self.world.list_data_copies()
        self.assertIn("pending", copy.name)
        self.runner = FakeRunner(self.world)
        return data


class TestInstallerAfterADeadRun(DeadRunCase):
    def test_the_next_run_of_any_mode_restores_first(self) -> None:
        for died in ("--managed", "--unmanaged"):
            for mode in MODES:
                with self.subTest(died=died, mode=mode):
                    self.setUp()
                    data = self.die_in(died)

                    code, output, errors = self.run_installer(*mode)

                    self.assertEqual((code, errors), (0, ""))
                    self.assertIn("An earlier run left a restore pending", output)
                    self.assertEqual(self.world.read_data(), data)
                    names = [path.name for path in self.world.list_data_copies()]
                    self.assertFalse([name for name in names if "pending" in name])

    def test_a_missing_claude_does_not_hold_back_the_restore(self) -> None:
        for mode in MODES:
            with self.subTest(mode=mode):
                self.setUp()
                data = self.die_in("--managed")

                code, _, errors = self.world.run(
                    [*mode, *self.account_directories], self.runner, {}
                )

                self.assertEqual(code, 1)
                self.assertIn("No claude on PATH", errors)
                self.assertEqual(self.world.read_data(), data)

    def test_two_pending_copies_stop_every_mode(self) -> None:
        self.die_in("--managed")
        [first] = self.world.list_data_copies()
        second = first.with_name("ctx-data.pending.other")
        (second / "data").mkdir(parents=True)
        for mode in MODES:
            with self.subTest(mode=mode):
                self.runner = FakeRunner(self.world)

                code, _, errors = self.run_installer(*mode)

                self.assertEqual(code, 1)
                self.assertIn(str(first), errors)
                self.assertIn(str(second), errors)
                self.assertEqual(self.runner.claude_calls, [])
                self.assertEqual(self.runner.root_calls, [])
                self.assertEqual(self.world.read_data(), {})

    def test_a_restore_that_fails_stays_pending(self) -> None:
        data = self.die_in("--managed")
        blocker = self.world.layout.data_directory / "accounts.json"
        blocker.mkdir(parents=True)

        code, _, errors = self.run_installer()

        self.assertEqual(code, 1)
        [copy] = self.world.list_data_copies()
        self.assertIn(f"could not be restored from {copy}", errors)
        self.assertEqual(self.runner.claude_calls, [])
        blocker.rmdir()
        self.runner = FakeRunner(self.world)
        code, _, errors = self.run_installer()
        self.assertEqual((code, errors), (0, ""))
        self.assertEqual(self.world.read_data(), data)


class TestInterruptedRestore(DeadRunCase):

    def test_interrupt_of_the_pending_restore_names_the_copy_and_the_command(
        self,
    ) -> None:
        for mode in MODES:
            with self.subTest(mode=mode):
                self.setUp()
                data = self.die_in("--managed")
                [copy] = self.world.list_data_copies()

                with mock.patch.object(
                    DataGuard, "_restore_file", side_effect=KeyboardInterrupt
                ):
                    code, _, errors = self.run_installer(*mode)

                self.assertEqual(code, 1)
                self.assertIn("Interrupted. Stop.", errors)
                self.assertIn("still pending", errors)
                self.assertIn(str(copy), errors)
                command = shlex.join(
                    [
                        sys.executable,
                        "-m",
                        "ctx_installer",
                        *mode,
                        *self.account_directories,
                    ]
                )
                self.assertIn(f"Run again: {command}", errors)
                self.assertEqual(self.runner.claude_calls, [])
                self.runner = FakeRunner(self.world)
                code, _, errors = self.run_installer(*mode)
                self.assertEqual((code, errors), (0, ""))
                self.assertEqual(self.world.read_data(), data)


class TestTwoRuns(ManagedCase):
    def test_a_second_run_is_refused_while_the_first_one_works(self) -> None:
        for first in (["--managed"], []):
            for second in MODES:
                with self.subTest(first=first, second=second):
                    self.setUp()
                    self.check_interleaved(first, second)

    def check_interleaved(self, first: list[str], second: list[str]) -> None:
        other = FakeRunner(self.world)
        results: list[tuple[int, str, str]] = []

        def run_second(command: list[str] | None = None) -> None:
            if not results:
                results.append(
                    self.world.run([*second, *self.account_directories], other)
                )

        if first:
            self.world.terminal.on_question = run_second
        else:
            self.runner.on_command = run_second

        code, _, errors = self.run_installer(*first)

        self.assertEqual((code, errors), (0, ""))
        [(second_code, _, second_errors)] = results
        self.assertEqual(second_code, 1)
        self.assertIn("Another run of the installer is in progress", second_errors)
        self.assertEqual(other.git_calls, [])
        self.assertEqual(other.claude_calls, [])
        self.assertEqual(other.root_calls, [])


class TestDataGuard(ManagedCase):
    OLD = b'{"run": 1}\n'

    def restore_pending(self) -> None:
        with contextlib.redirect_stdout(io.StringIO()):
            DataGuard(self.world.layout).restore_pending()

    def take_and_change(self, name: str, saved: bytes, changed: bytes | None) -> Path:
        data_directory = self.world.layout.data_directory
        target = data_directory / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(saved)
        DataGuard(self.world.layout).take()
        if changed is None:
            target.unlink()
        else:
            target.write_bytes(changed)
        return target

    def test_restore_keeps_newer_data(self) -> None:
        new = b'{"run": 2}\n'
        cases = [
            ("deleted", "ledger/s.jsonl", TestDataGuard.OLD, None, TestDataGuard.OLD),
            (
                "grown",
                "ledger/s.jsonl",
                TestDataGuard.OLD,
                TestDataGuard.OLD + new,
                TestDataGuard.OLD + new,
            ),
            (
                "truncated",
                "ledger/s.jsonl",
                TestDataGuard.OLD + new,
                TestDataGuard.OLD,
                TestDataGuard.OLD + new,
            ),
            (
                "started anew",
                "ledger/s.jsonl",
                TestDataGuard.OLD,
                new,
                TestDataGuard.OLD + new,
            ),
            (
                "half a line",
                "ledger/s.jsonl",
                TestDataGuard.OLD,
                TestDataGuard.OLD[:4],
                TestDataGuard.OLD,
            ),
            (
                "extended without a newline",
                "ledger/s.jsonl",
                b'{"run": 1}',
                b'{"run": 1}extra\n',
                b'{"run": 1}extra\n',
            ),
            ("other file", "accounts.json", b"{}\n", b"{}\n{}\n", b"{}\n"),
        ]
        for label, name, saved, changed, expected in cases:
            with self.subTest(label=label):
                self.setUp()
                target = self.take_and_change(name, saved, changed)

                self.restore_pending()

                self.assertEqual(target.read_bytes(), expected)
                [copy] = self.world.list_data_copies()
                self.assertIn("verified", copy.name)
                files = [path.name for path in target.parent.iterdir()]
                self.assertEqual(files, [target.name])

    def test_a_file_without_a_final_newline_is_settled_once(self) -> None:
        old = TestDataGuard.OLD
        cases = [
            ("half a line appended", old + b'{"r"', old + b'{"r"'),
            ("started anew", b'{"run": 2}', old + b'{"run": 2}'),
        ]
        for label, live, expected in cases:
            with self.subTest(label=label):
                self.setUp()
                target = self.take_and_change("ledger/s.jsonl", old, live)

                self.restore_pending()
                [copy] = self.world.list_data_copies()
                self.restore_pending()

                self.assertIn("verified", copy.name)
                self.assertEqual(target.read_bytes(), expected)

    def test_saved_lines_without_a_final_newline_are_joined_once(self) -> None:
        target = self.take_and_change("ledger/s.jsonl", b'{"run": 1}', b'{"r": 2}\n')

        self.restore_pending()
        self.restore_pending()

        self.assertEqual(target.read_bytes(), b'{"run": 1}\n{"r": 2}\n')

    def test_a_copy_that_does_not_finish_leaves_no_folder(self) -> None:
        def copy_half(source: Path, target: Path) -> None:
            target.mkdir()
            (target / "half").write_bytes(b"{")
            raise failure

        for failure in (OSError("disk full"), KeyboardInterrupt()):
            with self.subTest(failure=type(failure).__name__):
                self.setUp()
                self.install_personal()

                with mock.patch("shutil.copytree", side_effect=copy_half):
                    with self.assertRaises(type(failure)):
                        DataGuard(self.world.layout).take()

                self.assertEqual(self.world.list_data_copies(), [])

    def test_new_files_stay_and_a_half_taken_copy_is_ignored(self) -> None:
        self.take_and_change("ledger/s.jsonl", TestDataGuard.OLD, TestDataGuard.OLD)
        [copy] = self.world.list_data_copies()
        copy.rename(copy.with_name("ctx-data.taking.abc"))
        newer = self.world.layout.data_directory / "ledger/s.jsonl"
        newer.write_bytes(b"other\n")

        self.restore_pending()

        self.assertEqual(newer.read_bytes(), b"other\n")

    def test_a_second_pending_copy_is_named_and_nothing_is_restored(self) -> None:
        target = self.take_and_change("accounts.json", b"{}\n", None)
        second = self.world.layout.data_copy_directory / "ctx-data.pending.two"
        (second / "data").mkdir(parents=True)

        with self.assertRaisesRegex(InstallerError, "More than one copy"):
            self.restore_pending()

        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
