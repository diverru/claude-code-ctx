import shlex
import sys
from pathlib import Path

from ctx_installer.account_parser import AccountParser
from ctx_installer.arguments import InstallerArguments
from ctx_installer.claude_client import ClaudeClient
from ctx_installer.codes import InstallMode, PluginIdentity
from ctx_installer.data_guard import DataGuard
from ctx_installer.errors import InstallerError, InterruptedRunError, UsageError
from ctx_installer.installer import ContextInstaller
from ctx_installer.managed_installer import ManagedInstaller
from ctx_installer.managed_site import ManagedSite
from ctx_installer.plugin_source import PluginSource
from ctx_installer.records import (
    InstallLayout,
    ManagedLayout,
    PluginRelease,
)
from ctx_installer.run_lock import RunLock
from ctx_installer.runner import CommandRunner
from ctx_installer.terminal import Terminal
from ctx_installer.unmanaged_installer import UnmanagedInstaller


class InstallerCommand:
    """The command line of the installer; returns the process exit code."""

    def __init__(
        self,
        *,
        repository: Path,
        home: Path,
        environment: dict[str, str],
        working_directory: Path,
        runner: CommandRunner,
        managed_layout: ManagedLayout,
        terminal: Terminal,
    ) -> None:
        self.repository = repository
        self.home = home
        self.environment = environment
        self.working_directory = working_directory
        self.runner = runner
        self.managed_layout = managed_layout
        self.terminal = terminal

    def run(self, argv: list[str]) -> int:
        arguments = InstallerArguments(prog="python -m ctx_installer").parse_args(argv)
        try:
            mode = self._get_mode(arguments)
            account_directories = AccountParser.parse(arguments.account_directories)
        except UsageError as error:
            usage = (
                "Usage: python -m ctx_installer [--managed | --unmanaged] "
                "[--claude PATH] <account dir>...\n"
                "Each argument is the absolute config dir of one account.\n"
                "--claude gives the claude binary; default: claude on PATH."
            )
            print(f"{error}\n{usage}", file=sys.stderr)
            return 2
        layout = InstallLayout.from_home(self.home)
        try:
            with RunLock(layout.lock_file):
                release = self._install(
                    mode=mode,
                    layout=layout,
                    account_directories=account_directories,
                    claude_path=arguments.claude,
                )
        except InterruptedRunError as error:
            command = [sys.executable, "-m", "ctx_installer"]
            if mode is not InstallMode.PERSONAL:
                command.append(f"--{mode}")
            if arguments.claude:
                command += ["--claude", arguments.claude]
            lines = [
                f"{self._describe(error.reason)} Stop.",
                f"State reached: {error.state}.",
                *error.notes,
                f"Run again: {shlex.join([*command, *arguments.account_directories])}",
            ]
            print("\n".join(lines), file=sys.stderr)
            return 1
        except (InstallerError, OSError) as error:
            print(f"{self._describe(error)} Stop.", file=sys.stderr)
            return 1
        self._print_result(mode, release, account_directories)
        return 0

    @classmethod
    def _get_mode(cls, arguments: InstallerArguments) -> InstallMode:
        if arguments.managed and arguments.unmanaged:
            raise UsageError("Give --managed or --unmanaged, not both.")
        if arguments.managed:
            return InstallMode.MANAGED
        if arguments.unmanaged:
            return InstallMode.UNMANAGED
        return InstallMode.PERSONAL

    def _install(
        self,
        mode: InstallMode,
        layout: InstallLayout,
        account_directories: list[str],
        claude_path: str,
    ) -> PluginRelease:
        source = PluginSource(runner=self.runner, repository=self.repository)
        site = ManagedSite(layout=self.managed_layout, runner=self.runner)
        if mode is InstallMode.PERSONAL and site.drop_in.is_present:
            raise InstallerError(
                f"{self.managed_layout.drop_in_file} makes "
                f"{PluginIdentity.PLUGIN_NAME} the organization's mod. Upgrade it "
                "with --managed, or go back with --unmanaged."
            )
        DataGuard(layout).restore_pending()
        claude = ClaudeClient(
            runner=self.runner,
            path=ClaudeClient.resolve_path(
                claude_path, self.environment, self.working_directory
            ),
            account_directories=account_directories,
            layout=layout,
        )
        if mode is InstallMode.PERSONAL:
            return ContextInstaller(
                layout=layout,
                account_directories=account_directories,
                source=source,
                claude=claude,
            ).install()
        installers = {
            InstallMode.MANAGED: ManagedInstaller,
            InstallMode.UNMANAGED: UnmanagedInstaller,
        }
        return installers[mode](
            layout=layout,
            account_directories=account_directories,
            source=source,
            claude=claude,
            site=site,
            terminal=self.terminal,
        ).install()

    @classmethod
    def _print_result(
        cls, mode: InstallMode, release: PluginRelease, account_directories: list[str]
    ) -> None:
        print("Accounts:")
        print("\n".join(f"  {directory}" for directory in account_directories))
        installed = (
            f"{PluginIdentity.PLUGIN_NAME} {release.version} installed from "
            f"{release.short_commit}"
        )
        check = "check /plugin in a fresh session of each account."
        if mode is InstallMode.PERSONAL:
            print(f"{installed}. {check.capitalize()}")
            return
        kind = "a personal mod"
        if mode is InstallMode.MANAGED:
            kind = "the organization's mod"
        print(f"{installed} as {kind}.")
        print(f"Restart open Claude Code sessions, then {check}")

    @classmethod
    def _describe(cls, error: BaseException) -> str:
        if isinstance(error, KeyboardInterrupt):
            return "Interrupted."
        if not isinstance(error, OSError):
            return str(error)
        description = error.strerror or type(error).__name__
        if error.filename is None:
            return f"{description}."
        return f"{description}: {error.filename}."
