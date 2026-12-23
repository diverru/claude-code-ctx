import os
import tempfile
import unittest
from pathlib import Path

from ctx_installer.claude_client import ClaudeClient
from ctx_installer.errors import InstallerError


class TestClaudePath(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(os.path.realpath(directory.name))
        self.binary = self.root / "claude"
        self.binary.write_text("#!/bin/sh\n")
        self.binary.chmod(0o755)

    def test_claude_of_path_is_the_default(self) -> None:
        environment = {"PATH": str(self.root)}

        path = ClaudeClient.resolve_path("", environment, Path("/work"))

        self.assertEqual(path, self.binary)

    def test_given_path_wins_over_path(self) -> None:
        environment = {"PATH": str(self.root)}

        path = ClaudeClient.resolve_path("./bin/claude", environment, Path("/work"))

        self.assertEqual(path, Path("/work/bin/claude"))

    def test_no_claude_on_path_is_refused(self) -> None:
        with self.assertRaisesRegex(InstallerError, "--claude"):
            ClaudeClient.resolve_path("", {}, Path("/work"))
