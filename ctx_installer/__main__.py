import os
import sys
from pathlib import Path

from ctx_installer.command import InstallerCommand
from ctx_installer.records import ManagedLayout
from ctx_installer.runner import CommandRunner
from ctx_installer.terminal import Terminal


def main() -> None:
    os.umask(0o077)
    environment = dict(os.environ)
    command = InstallerCommand(
        repository=Path(__file__).resolve().parents[1],
        home=Path.home(),
        environment=environment,
        working_directory=Path.cwd(),
        runner=CommandRunner(environment=environment),
        managed_layout=ManagedLayout.from_base(Path("/"), owner_id=0, group_id=0),
        terminal=Terminal(),
    )
    sys.exit(command.run(sys.argv[1:]))


if __name__ == "__main__":
    main()
