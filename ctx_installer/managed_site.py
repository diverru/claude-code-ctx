import os
import stat
from pathlib import Path

from ctx_installer.drop_in_store import DropInStore
from ctx_installer.errors import InstallerError
from ctx_installer.path_walker import PathWalker
from ctx_installer.records import ManagedLayout
from ctx_installer.root_command_runner import RootCommandRunner
from ctx_installer.root_path_checker import RootPathChecker
from ctx_installer.root_store import RootStore
from ctx_installer.runner import CommandRunner
from ctx_installer.stage import StageDirectory


class ManagedSite:
    """The root-owned install on this Mac and the commands that change it."""

    def __init__(self, *, layout: ManagedLayout, runner: CommandRunner) -> None:
        self.layout = layout
        self.root_runner = RootCommandRunner(runner)
        self.path_checker = RootPathChecker(layout=layout, runner=runner)
        self.drop_in = DropInStore(layout)
        self.root_store = RootStore(layout=layout, path_checker=self.path_checker)

    def read_stages(self) -> list[StageDirectory]:
        """Checks that what is there is ours and only root's, and lists the versions."""
        self.path_checker.check(self.layout.drop_in_file)
        self.drop_in.validate()
        stages = self.root_store.read_stages()
        for path in self.list_temporary_files():
            self._check_temporary_file(path)
        return stages

    def list_temporary_files(self) -> list[Path]:
        """What a stopped write may have left."""
        files = []
        for path in (
            self.layout.drop_in_temporary_file,
            self.layout.root_manifest_temporary_file,
        ):
            if PathWalker.is_present(path):
                files.append(path)
        return files

    def _check_temporary_file(self, path: Path) -> None:
        self.path_checker.check(path)
        if not stat.S_ISREG(os.lstat(path).st_mode):
            raise InstallerError(f"{path} is not a plain file.")
