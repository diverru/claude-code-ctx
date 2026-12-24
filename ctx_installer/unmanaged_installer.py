from pathlib import Path

from ctx_installer.claude_client import ClaudeClient
from ctx_installer.codes import PluginIdentity
from ctx_installer.data_guard import DataGuard
from ctx_installer.errors import InstallerError, InterruptedRunError
from ctx_installer.index_reader import PluginIndexReader
from ctx_installer.installer import ContextInstaller
from ctx_installer.managed_site import ManagedSite
from ctx_installer.path_walker import PathWalker
from ctx_installer.plugin_source import PluginSource
from ctx_installer.records import (
    IndexState,
    InstallLayout,
    PluginRelease,
)
from ctx_installer.release_preparer import ReleasePreparer
from ctx_installer.stage import StageDirectory
from ctx_installer.terminal import Terminal


class UnmanagedInstaller:
    """Takes the organization's copy away and installs the personal one again."""

    def __init__(
        self,
        *,
        layout: InstallLayout,
        account_directories: list[str],
        source: PluginSource,
        claude: ClaudeClient,
        site: ManagedSite,
        terminal: Terminal,
    ) -> None:
        self.layout = layout
        self.account_directories = account_directories
        self.source = source
        self.claude = claude
        self.site = site
        self.terminal = terminal
        self.data_guard = DataGuard(layout)
        self.context_installer = ContextInstaller(
            layout=layout,
            account_directories=account_directories,
            source=source,
            claude=claude,
            is_managed_record_allowed=True,
            other_source=site.layout.root_directory,
        )

    def install(self) -> PluginRelease:
        index = self._check_prerequisites()
        preparer = ReleasePreparer(source=self.source, claude=self.claude)
        prepared = preparer.read()
        stages = self.site.read_stages()
        if (
            self._list_drop_in_files()
            or self.site.root_store.is_present
            or self._is_removing_marketplace(index)
        ):
            self._confirm(stages, index)
        try:
            self.context_installer.prepare(prepared)
            self._remove_organization_copy(index)
            release = self.context_installer.activate()
            self._verify_no_managed_record()
            self.data_guard.discard()
        except (InstallerError, OSError, KeyboardInterrupt) as error:
            # The data comes first: nothing after it may keep it from coming back.
            notes = self.data_guard.recover()
            self.context_installer.roll_back()
            try:
                state = self._describe_state()
            except (InstallerError, OSError, KeyboardInterrupt):
                state = "unknown, it could not be read"
            raise InterruptedRunError(reason=error, state=state, notes=notes) from error
        return release

    def _read_index(self) -> IndexState:
        return PluginIndexReader.read(
            self.layout,
            other_source=self.site.layout.root_directory,
            is_managed_record_allowed=True,
        )

    def _check_prerequisites(self) -> IndexState:
        """What would stop the personal install is found before the question."""
        self.context_installer.validate()
        index = self._read_index()
        PluginIndexReader.validate_marketplace_records(
            index, [PluginIdentity.PLUGIN_KEY]
        )
        self.data_guard.validate_source()
        return index

    def _is_removing_marketplace(self, index: IndexState) -> bool:
        """A registration of the root folder, or a managed record that must go."""
        is_at_root = index.known_source_path == str(self.site.layout.root_directory)
        return is_at_root or index.has_managed_record

    def _confirm(self, stages: list[StageDirectory], index: IndexState) -> None:
        layout = self.site.layout
        lines = []
        drop_in_files = self._list_drop_in_files()
        if drop_in_files or self.site.root_store.is_present:
            lines.append("Removed as root:")
        lines += [f"  {path}" for path in drop_in_files]
        if self.site.root_store.is_present:
            files = self.site.root_store.list_files(layout.root_directory)
            lines += [f"  {path}" for path in files]
            lines += [f"  {stage.path}/" for stage in stages]
            lines.append(f"  {layout.root_directory}/")
        if self._is_removing_marketplace(index):
            lines.append(
                f"Removed as you: the {PluginIdentity.MARKETPLACE_NAME} marketplace "
                "registration; plugin data stays."
            )
        lines.append(
            f"Written as you: {self.layout.marketplace_directory} and the personal "
            f"{PluginIdentity.PLUGIN_KEY}."
        )
        print("\n".join(lines))
        if not self.terminal.ask_confirmation("Proceed?"):
            raise InstallerError("Not confirmed; nothing changed.")

    def _remove_organization_copy(self, index: IndexState) -> None:
        drop_in_files = self._list_drop_in_files()
        if drop_in_files:
            self.site.root_runner.remove_files(drop_in_files)
        self.data_guard.take()
        if self._is_removing_marketplace(index):
            self._remove_marketplace(index)
        self.data_guard.restore_and_verify()
        if self.site.root_store.is_present:
            self.site.root_runner.remove_trees([self.site.layout.root_directory])

    def _remove_marketplace(self, index: IndexState) -> None:
        """Takes the managed record with it: no settings declare the marketplace now."""
        PluginIndexReader.validate_marketplace_records(
            self._read_index(), [PluginIdentity.PLUGIN_KEY]
        )
        # A removal needs a registration; the staged personal marketplace gives one.
        if index.known_source_path is None:
            marketplace = str(self.layout.marketplace_directory)
            self.claude.run_shared(
                ["plugin", "marketplace", "add", marketplace, "--scope", "user"]
            )
        self.claude.run_shared(
            ["plugin", "marketplace", "remove", PluginIdentity.MARKETPLACE_NAME]
        )

    def _verify_no_managed_record(self) -> None:
        if self._read_index().has_managed_record:
            raise InstallerError(
                f"installed_plugins.json still records {PluginIdentity.PLUGIN_KEY} as "
                "managed. Start a Claude Code session, which drops that record, and "
                "run this command again."
            )

    def _list_drop_in_files(self) -> list[Path]:
        """The drop-in and the temporary file a stopped write may have left."""
        files = []
        for path in (
            self.site.layout.drop_in_file,
            self.site.layout.drop_in_temporary_file,
        ):
            if PathWalker.is_present(path):
                files.append(path)
        return files

    def _describe_state(self) -> str:
        """Read from the disk: a root command can fail after it took effect."""
        if self.site.drop_in.is_present:
            return "the organization's copy is still active"
        if self.site.root_store.is_present:
            return "the managed drop-in is removed, the root folder is still there"
        return (
            "the organization's copy is removed, the personal one may not be "
            "complete yet"
        )
