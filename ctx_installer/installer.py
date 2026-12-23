import sys
from pathlib import Path

from ctx_installer.accounts_store import AccountsStore
from ctx_installer.claude_client import ClaudeClient
from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import InstalledPlugin, SettingsDocument
from ctx_installer.errors import InstallerError
from ctx_installer.index_reader import PluginIndexReader
from ctx_installer.json_document import JsonDocument
from ctx_installer.link_checker import SharedLinkChecker
from ctx_installer.manifest_store import ManifestStore
from ctx_installer.plugin_source import PluginSource
from ctx_installer.records import (
    AccountEntry,
    IndexState,
    InstallLayout,
    InstallResult,
    PluginRelease,
    PreparedRelease,
)
from ctx_installer.release_preparer import ReleasePreparer
from ctx_installer.stage import StageDirectory
from ctx_installer.tree_comparer import TreeComparer


class ContextInstaller:
    """Installs or upgrades the ctx mod from origin/main for the given accounts."""

    def __init__(
        self,
        *,
        layout: InstallLayout,
        accounts: list[AccountEntry],
        source: PluginSource,
        claude: ClaudeClient,
        is_managed_record_allowed: bool = False,
        other_source: Path | None = None,
    ) -> None:
        self.layout = layout
        self.accounts = accounts
        self.source = source
        self.claude = claude
        self.is_managed_record_allowed = is_managed_record_allowed
        self.other_source = other_source
        self.manifest_store = ManifestStore(
            marketplace_directory=layout.marketplace_directory,
            manifest_file=layout.manifest_file,
        )
        self.accounts_store = AccountsStore(layout)
        self.release: PluginRelease | None = None
        self.stage: StageDirectory | None = None
        self.previous_stage: StageDirectory | None = None
        self.previous_manifest: str | None = None
        self.is_activated = False

    def install(self) -> InstallResult:
        preparer = ReleasePreparer(source=self.source, claude=self.claude)
        self.prepare(preparer.read())
        try:
            return self.activate()
        except BaseException:
            self.roll_back()
            raise

    def validate(self) -> None:
        """What would stop the install, found before anything is written."""
        self.claude.validate_executable()
        SharedLinkChecker.check(accounts=self.accounts, layout=self.layout)
        self._read_index()
        marketplace = self.layout.marketplace_directory
        guarded = [
            marketplace,
            marketplace / ".claude-plugin",
            self.layout.data_directory,
        ]
        if any(path.is_symlink() for path in guarded):
            raise InstallerError("Marketplace or data path is a link.")
        self.accounts_store.validate_existing()
        self.manifest_store.read_previous_stage()

    def prepare(self, prepared: PreparedRelease) -> None:
        """Stages the release and names it in the manifest; nothing installed changes."""
        self.validate()
        marketplace = self.layout.marketplace_directory
        (marketplace / ".claude-plugin").mkdir(parents=True, exist_ok=True)
        self.layout.data_directory.mkdir(parents=True, exist_ok=True)
        self.previous_stage = self.manifest_store.read_previous_stage()
        self.previous_manifest = self.manifest_store.read_text()
        stage = StageDirectory.create(marketplace, prepared.release.version)
        try:
            stage.extract(prepared.archive)
            stage.validate_manifest(prepared.release)
            self.claude.run(["plugin", "validate", str(stage.path)])
            self.manifest_store.write(stage)
            self.claude.run(["plugin", "validate", str(marketplace)])
        except BaseException:
            self._discard_stage(stage)
            raise
        self.release = prepared.release
        self.stage = stage

    def roll_back(self) -> None:
        """Returns to the previous manifest unless the plugin got installed."""
        # With no previous one the new stage stays named, and the next run replaces it.
        if self.previous_manifest is None or self.is_activated:
            return
        if self.stage is not None:
            self._discard_stage(self.stage)

    def activate(self) -> InstallResult:
        """Registers, installs and verifies what prepare() staged."""
        state = self._read_index()
        if state.has_user_plugin:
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
        marketplace = str(self.layout.marketplace_directory)
        if state.known_source_path is None:
            self.claude.run_shared(
                ["plugin", "marketplace", "add", marketplace, "--scope", "user"]
            )
        else:
            self.claude.run_shared(
                ["plugin", "marketplace", "update", PluginIdentity.MARKETPLACE_NAME]
            )
        self.claude.run(
            ["plugin", "install", PluginIdentity.PLUGIN_KEY, "--scope", "user"]
        )
        # Recorded before the check: a failed check does not undo the install.
        self.is_activated = True
        SharedLinkChecker.check(accounts=self.accounts, layout=self.layout)
        mapping = AccountsStore.build_mapping(self.accounts)
        self.accounts_store.write_merged(mapping)
        self.claude.run(["plugin", "list"])
        self._verify_installed(self.stage, self.release)
        mapping_lines = self.accounts_store.read_mapping_lines(mapping)
        if self.previous_stage is not None:
            self.previous_stage.remove_previous(self.stage)
        return InstallResult(release=self.release, mapping_lines=mapping_lines)

    def _read_index(self) -> IndexState:
        return PluginIndexReader.read(
            self.layout,
            other_source=self.other_source,
            is_managed_record_allowed=self.is_managed_record_allowed,
        )

    def _verify_installed(self, stage: StageDirectory, release: PluginRelease) -> None:
        installed = PluginIndexReader.read_installed(self.layout)
        entry = PluginIndexReader.get_user_entry(
            installed, is_managed_record_allowed=self.is_managed_record_allowed
        )
        if entry is None or entry.version != release.version:
            raise InstallerError(
                f"installed_plugins.json has no user-scope {PluginIdentity.PLUGIN_KEY} "
                f"{release.version}."
            )
        settings = JsonDocument.read(
            self.layout.settings_file, SettingsDocument, "settings.json"
        )
        if settings.enabled_plugins.get(PluginIdentity.PLUGIN_KEY) is not True:
            raise InstallerError(
                f"{PluginIdentity.PLUGIN_KEY} is not enabled in settings.json."
            )
        self._compare_copy(stage=stage, release=release, entry=entry)

    @classmethod
    def _compare_copy(
        cls, *, stage: StageDirectory, release: PluginRelease, entry: InstalledPlugin
    ) -> None:
        if not entry.install_path:
            raise InstallerError(
                f"installed_plugins.json has no installPath for {PluginIdentity.PLUGIN_KEY}."
            )
        message = (
            f"The installed copy in {entry.install_path} differs from "
            f"commit {release.short_commit}."
        )
        installed_directory = Path(entry.install_path)
        if not installed_directory.is_dir():
            raise InstallerError(message)
        differences = TreeComparer.get_differences(stage.path, installed_directory)
        if differences:
            for line in differences[:20]:
                print(line, file=sys.stderr)
            raise InstallerError(message)

    def _discard_stage(self, stage: StageDirectory) -> None:
        """Never raises over the failure that brought it here."""
        try:
            # A manifest that was never switched to this stage is not rewritten.
            if self.manifest_store.is_stage_in_use(stage):
                self.manifest_store.restore(self.previous_manifest)
        except (InstallerError, OSError, KeyboardInterrupt) as error:
            reason = str(error) or "interrupted"
            print(f"Cannot restore the marketplace manifest: {reason}", file=sys.stderr)
        try:
            if not self.manifest_store.is_stage_in_use(stage):
                stage.remove()
        except (OSError, KeyboardInterrupt) as error:
            reason = str(error) or "interrupted"
            print(f"Cannot remove the stage {stage.path}: {reason}", file=sys.stderr)
