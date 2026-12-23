from ctx_installer.accounts_store import AccountsStore
from ctx_installer.claude_client import ClaudeClient
from ctx_installer.codes import PluginIdentity
from ctx_installer.data_guard import DataGuard
from ctx_installer.errors import InstallerError, InterruptedRunError
from ctx_installer.index_reader import PluginIndexReader
from ctx_installer.json_document import JsonDocument
from ctx_installer.link_checker import SharedLinkChecker
from ctx_installer.managed_site import ManagedSite
from ctx_installer.path_walker import PathWalker
from ctx_installer.plugin_source import PluginSource
from ctx_installer.policy_checker import ManagedPolicyChecker
from ctx_installer.records import (
    AccountEntry,
    IndexState,
    InstallLayout,
    InstallResult,
)
from ctx_installer.release_preparer import ReleasePreparer
from ctx_installer.root_archive import RootArchive
from ctx_installer.stage import StageDirectory
from ctx_installer.terminal import Terminal


class ManagedInstaller:
    """Makes ctx the organization's mod: a root-owned copy and one managed drop-in."""

    def __init__(
        self,
        *,
        layout: InstallLayout,
        accounts: list[AccountEntry],
        source: PluginSource,
        claude: ClaudeClient,
        site: ManagedSite,
        terminal: Terminal,
    ) -> None:
        self.layout = layout
        self.accounts = accounts
        self.source = source
        self.claude = claude
        self.site = site
        self.terminal = terminal
        self.accounts_store = AccountsStore(layout)
        self.data_guard = DataGuard(layout)
        self.policy_checker = ManagedPolicyChecker(site.layout)
        self.is_upgrade = False
        self.is_personal_removal_started = False

    def install(self) -> InstallResult:
        preparer = ReleasePreparer(source=self.source, claude=self.claude)
        prepared = preparer.read()
        self.claude.validate_executable()
        SharedLinkChecker.check(accounts=self.accounts, layout=self.layout)
        # The paths are checked first: the policy checker reads files under them.
        previous_stages = self.site.read_stages()
        self.policy_checker.check(self.accounts)
        self.is_upgrade = self.site.drop_in.is_present
        index = self._read_index(self.is_upgrade)
        if not self.is_upgrade:
            PluginIndexReader.validate_marketplace_records(
                index, [PluginIdentity.PLUGIN_KEY]
            )
        elif index.has_user_plugin:
            raise InstallerError(
                f"A user-scope {PluginIdentity.PLUGIN_KEY} is recorded beside the "
                "organization's mod. Start a Claude Code session so that it relabels "
                "the record, or run --unmanaged and then --managed."
            )
        self.accounts_store.validate_existing()
        self.data_guard.validate_source()
        name = preparer.validate(prepared)
        content = RootArchive.from_git_archive(prepared.archive)
        stage = StageDirectory(self.site.layout.root_directory / name)
        self._confirm(
            stage=stage,
            content=content,
            previous_stages=previous_stages,
            index=index,
        )
        try:
            self._place_root_copy(stage, content)
            if not self.is_upgrade:
                self._remove_personal_copy(index)
            mapping = self._write_mapping()
            self._write_drop_in()
            if previous_stages:
                self.site.root_runner.remove_trees(
                    [previous.path for previous in previous_stages]
                )
            self._verify(stage, content, previous_stages)
            mapping_lines = self.accounts_store.read_mapping_lines(mapping)
            self.data_guard.discard()
        except (InstallerError, OSError, KeyboardInterrupt) as error:
            raise self._recover(error, stage=stage, original=index) from error
        return InstallResult(release=prepared.release, mapping_lines=mapping_lines)

    def _read_index(self, is_managed_record_allowed: bool) -> IndexState:
        return PluginIndexReader.read(
            self.layout,
            other_source=self.site.layout.root_directory,
            is_managed_record_allowed=is_managed_record_allowed,
        )

    def _confirm(
        self,
        *,
        stage: StageDirectory,
        content: RootArchive,
        previous_stages: list[StageDirectory],
        index: IndexState,
    ) -> None:
        lines = ["Written as root:"]
        lines += [f"  {stage.path / name}" for name in sorted(content.files)]
        lines.append(f"  {self.site.layout.root_manifest_file}")
        lines.append(f"  {self.site.layout.drop_in_file}")
        temporary_files = self.site.list_temporary_files()
        if previous_stages or temporary_files:
            lines.append("Removed as root:")
        lines += [f"  {path}" for path in temporary_files]
        for previous in previous_stages:
            files = self.site.root_store.list_files(previous.path)
            lines += [f"  {path}" for path in files]
            lines.append(f"  {previous.path}/")
        has_personal = index.has_user_plugin or index.known_source_path is not None
        if has_personal and not self.is_upgrade:
            lines.append(
                f"Removed as you: the personal {PluginIdentity.PLUGIN_KEY} and its "
                f"{PluginIdentity.MARKETPLACE_NAME} registration; plugin data stays."
            )
        print("\n".join(lines))
        if not self.terminal.ask_confirmation("Proceed?"):
            raise InstallerError("Not confirmed; nothing changed.")

    def _place_root_copy(self, stage: StageDirectory, content: RootArchive) -> None:
        layout = self.site.layout
        root_runner = self.site.root_runner
        root_runner.create_directories(
            [layout.root_directory, layout.root_manifest_file.parent, stage.path]
        )
        root_runner.extract(content.build_tar(), stage.path)
        root_runner.seal_tree(stage.path)
        self._report(self.site.root_store.get_differences(stage, content))
        store = self.site.root_store
        root_runner.replace_file(
            target=layout.root_manifest_file,
            temporary=layout.root_manifest_temporary_file,
            text=JsonDocument.build_text(store.manifest_store.build_value(stage)),
        )

    def _remove_personal_copy(self, index: IndexState) -> None:
        self.data_guard.take()
        self.is_personal_removal_started = True
        if index.has_user_plugin:
            self.claude.run_shared(
                [
                    "plugin",
                    "uninstall",
                    PluginIdentity.PLUGIN_KEY,
                    "--scope",
                    "user",
                    "--keep-data",
                ]
            )
        PluginIndexReader.validate_marketplace_records(self._read_index(True), [])
        if index.known_source_path is not None:
            self.claude.run_shared(
                ["plugin", "marketplace", "remove", PluginIdentity.MARKETPLACE_NAME]
            )
        self.data_guard.restore_and_verify()

    def _write_mapping(self) -> dict[str, str]:
        mapping = AccountsStore.build_mapping(self.accounts)
        if not self.accounts_store.is_mapping_stored(mapping):
            self.layout.data_directory.mkdir(parents=True, exist_ok=True)
            self.accounts_store.write_merged(mapping)
        return mapping

    def _write_drop_in(self) -> None:
        layout = self.site.layout
        missing = []
        for directory in (layout.settings_directory, layout.drop_in_directory):
            if not PathWalker.is_present(directory):
                missing.append(directory)
        if missing:
            self.site.root_runner.create_directories(missing)
        self.site.root_runner.replace_file(
            target=layout.drop_in_file,
            temporary=layout.drop_in_temporary_file,
            text=self.site.drop_in.build_text(),
        )

    def _verify(
        self,
        stage: StageDirectory,
        content: RootArchive,
        previous_stages: list[StageDirectory],
    ) -> None:
        layout = self.site.layout
        store = self.site.root_store
        problems = store.get_differences(stage, content)
        manifest = JsonDocument.build_text(store.manifest_store.build_value(stage))
        expected = {
            layout.root_manifest_file: manifest,
            layout.drop_in_file: self.site.drop_in.build_text(),
        }
        for path, text in expected.items():
            if not store.is_sealed(path, text.encode()):
                problems.append(f"Wrong content, owner or mode: {path}")
        for previous in previous_stages:
            if PathWalker.is_present(previous.path):
                problems.append(f"Not removed: {previous.path}")
        if self._read_index(True).has_user_plugin:
            problems.append(f"A user-scope {PluginIdentity.PLUGIN_KEY} is left.")
        self._report(problems)

    def _recover(
        self, error: BaseException, *, stage: StageDirectory, original: IndexState
    ) -> InterruptedRunError:
        notes = self.data_guard.recover()
        try:
            is_active = self.site.drop_in.is_present
        except (InstallerError, OSError, KeyboardInterrupt):
            # What cannot be looked at here, Claude Code cannot read either.
            is_active = False
        if self.is_personal_removal_started and not is_active:
            notes += self._put_personal_copy_back(original)
        if is_active:
            notes.append("Restart open Claude Code sessions.")
        try:
            state = self._describe_state(stage)
        except (InstallerError, OSError, KeyboardInterrupt):
            state = "unknown, it could not be read"
        return InterruptedRunError(reason=error, state=state, notes=notes)

    def _describe_state(self, stage: StageDirectory) -> str:
        """Read from the disk: a command can fail after it took effect."""
        is_named = self.site.root_store.is_manifest_naming(stage)
        if self.site.drop_in.is_present:
            version = "previous"
            if is_named:
                version = "new"
            return f"the organization's copy is active with the {version} version"
        manifest = "does not name"
        if is_named:
            manifest = "names"
        try:
            personal = "not installed"
            if self._read_index(True).has_user_plugin:
                personal = "installed"
        except InstallerError:
            personal = "in an unknown state"
        return (
            f"the organization's copy is not active, its manifest {manifest} the new "
            f"version, the personal copy is {personal}"
        )

    def _put_personal_copy_back(self, original: IndexState) -> list[str]:
        """Restores what was there before the run: registration, record or both."""
        source = original.known_source_path
        is_from_root = source == str(self.site.layout.root_directory)
        removed = "The personal copy"
        advice = "Install it with the command below without --managed."
        if is_from_root:
            removed = f"The {PluginIdentity.MARKETPLACE_NAME} registration"
            advice = ""
        notes = []
        try:
            index = self._read_index(True)
            is_unregistered = source is not None and index.known_source_path is None
            is_uninstalled = original.has_user_plugin and not index.has_user_plugin
            if not is_unregistered and not is_uninstalled:
                return []
            if not is_from_root and not self.layout.manifest_file.exists():
                return [
                    f"{removed} was removed and could not be put back: there is no "
                    f"{self.layout.manifest_file}. {advice}"
                ]
            if is_unregistered:
                self.claude.run(
                    ["plugin", "marketplace", "add", source, "--scope", "user"]
                )
                notes = [
                    f"The {PluginIdentity.MARKETPLACE_NAME} registration is put back."
                ]
            if is_uninstalled:
                self.claude.run(
                    ["plugin", "install", PluginIdentity.PLUGIN_KEY, "--scope", "user"]
                )
                notes = ["The personal copy is put back."]
        except (InstallerError, OSError, KeyboardInterrupt) as error:
            reason = str(error) or "interrupted"
            message = f"{removed} was removed and could not be put back ({reason})."
            return [f"{message} {advice}".rstrip()]
        # Checked once at the end, so that it cannot keep the install from running.
        try:
            SharedLinkChecker.check(accounts=self.accounts, layout=self.layout)
        except InstallerError as error:
            notes.append(str(error))
        return notes

    @classmethod
    def _report(cls, problems: list[str]) -> None:
        if problems:
            for line in problems[:20]:
                print(line)
            raise InstallerError(f"The root copy is not as written: {problems[0]}.")
