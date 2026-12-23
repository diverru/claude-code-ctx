import tempfile
import unittest
from pathlib import Path

from ctx_installer.errors import CommandError
from ctx_installer.runner import CommandRunner


class TestCommandRunner(unittest.TestCase):
    def test_capture_returns_the_output(self) -> None:
        runner = CommandRunner(environment={})

        self.assertEqual(runner.capture(["/bin/echo", "ok"]), b"ok\n")

    def test_a_failing_command_raises(self) -> None:
        with self.assertRaises(CommandError):
            CommandRunner(environment={}).capture(["/usr/bin/false"])

    def test_a_missing_program_raises(self) -> None:
        with self.assertRaises(CommandError):
            CommandRunner(environment={}).execute(["/nonexistent/program"], {})

    def test_the_injected_environment_is_the_whole_environment(self) -> None:
        runner = CommandRunner(environment={"FIRST": "1"})

        output = runner.capture(["/usr/bin/env"]).decode().splitlines()

        self.assertIn("FIRST=1", output)
        for line in output:
            self.assertFalse(line.startswith("HOME="))

    def test_execute_adds_its_own_variables(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "seen"
            runner = CommandRunner(environment={"FIRST": "1"})

            runner.execute(
                ["/bin/sh", "-c", 'echo "$FIRST $SECOND" > "$TARGET"'],
                {"SECOND": "2", "TARGET": str(target)},
            )

            self.assertEqual(target.read_text(), "1 2\n")


if __name__ == "__main__":
    unittest.main()
