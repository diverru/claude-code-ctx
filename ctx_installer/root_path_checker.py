import os
import stat
from pathlib import Path

from ctx_installer.errors import InstallerError
from ctx_installer.path_walker import PathWalker
from ctx_installer.records import ManagedLayout
from ctx_installer.runner import CommandRunner


class RootPathChecker:
    """Refuses a path that someone other than root could redirect or rewrite."""

    ACL_WRITE_RIGHTS = frozenset(
        {
            "write",
            "append",
            "delete",
            "delete_child",
            "add_file",
            "add_subdirectory",
            "writeattr",
            "writeextattr",
            "writesecurity",
            "chown",
        }
    )

    def __init__(self, *, layout: ManagedLayout, runner: CommandRunner) -> None:
        self.layout = layout
        self.runner = runner

    def check(self, path: Path) -> None:
        # Each step is checked for a link before the walk looks behind it.
        for step in PathWalker.walk(self.layout.base_directory, path):
            self._check_step(step)

    def _check_step(self, step: Path) -> None:
        status = os.lstat(step)
        if stat.S_ISLNK(status.st_mode):
            raise InstallerError(f"{step} is a link.")
        if (
            status.st_uid != self.layout.owner_id
            or status.st_mode & 0o022
            or self._has_write_grant(step)
        ):
            raise InstallerError(f"{step} is writable by someone other than root.")

    def _has_write_grant(self, step: Path) -> bool:
        listing = self.runner.capture(["/bin/ls", "-lde", str(step)])
        for line in listing.decode(errors="replace").splitlines()[1:]:
            rights = line.partition(" allow ")[2]
            granted = rights.strip().split(",")
            if RootPathChecker.ACL_WRITE_RIGHTS.intersection(granted):
                return True
        return False
