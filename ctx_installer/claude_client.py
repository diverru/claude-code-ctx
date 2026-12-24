import os
import shutil
from pathlib import Path

from ctx_installer.errors import InstallerError
from ctx_installer.link_checker import SharedLinkChecker
from ctx_installer.records import InstallLayout
from ctx_installer.runner import CommandRunner


class ClaudeClient:
    """The claude binary, run with the config directory of the first account."""

    def __init__(
        self,
        *,
        runner: CommandRunner,
        path: Path,
        account_directories: list[str],
        layout: InstallLayout,
    ) -> None:
        self.runner = runner
        self.path = path
        self.account_directories = account_directories
        self.layout = layout

    @staticmethod
    def resolve_path(
        configured: str, environment: dict[str, str], working_directory: Path
    ) -> Path:
        found = configured or shutil.which("claude", path=environment.get("PATH", ""))
        if not found:
            raise InstallerError("No claude on PATH; give its path with --claude.")
        # An absolute path keeps subprocess from searching PATH again.
        return working_directory / found

    def validate_executable(self) -> None:
        if not self.path.is_file() or not os.access(self.path, os.X_OK):
            raise InstallerError(f"Claude binary is not executable: {self.path}.")

    def run(self, arguments: list[str]) -> None:
        self.runner.execute(
            [str(self.path), *arguments],
            {"CLAUDE_CONFIG_DIR": self.account_directories[0]},
        )

    def run_shared(self, arguments: list[str]) -> None:
        """For a call that rewrites the shared files: they must stay shared."""
        self.run(arguments)
        SharedLinkChecker.check(
            account_directories=self.account_directories, layout=self.layout
        )
