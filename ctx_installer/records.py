from dataclasses import dataclass
from pathlib import Path

from ctx_installer.codes import ProfileName


@dataclass(frozen=True)
class AccountEntry:
    profile: ProfileName
    directory: str


@dataclass(frozen=True)
class PluginRelease:
    commit: str
    short_commit: str
    version: str


@dataclass(frozen=True)
class PreparedRelease:
    """One commit of the mod as read from git, so it is installed exactly as checked."""

    release: PluginRelease
    archive: bytes


@dataclass(frozen=True)
class IndexState:
    known_source_path: str | None
    has_user_plugin: bool
    has_managed_record: bool
    marketplace_plugin_ids: list[str]


@dataclass(frozen=True)
class InstallResult:
    release: PluginRelease
    mapping_lines: list[str]


@dataclass(frozen=True)
class InstallLayout:
    marketplace_directory: Path
    plugins_directory: Path
    data_directory: Path
    known_file: Path
    installed_file: Path
    manifest_file: Path
    accounts_file: Path
    settings_file: Path
    data_copy_directory: Path
    lock_file: Path

    @classmethod
    def from_home(cls, home: Path) -> "InstallLayout":
        marketplace_directory = home / ".local/share/claude-code-ctx-marketplace"
        plugins_directory = home / ".claude/plugins"
        data_directory = plugins_directory / "data/ctx-claude-code-ctx"
        data_copy_directory = home / ".local/share/claude-code-ctx-data-copies"
        return cls(
            marketplace_directory=marketplace_directory,
            plugins_directory=plugins_directory,
            data_directory=data_directory,
            known_file=plugins_directory / "known_marketplaces.json",
            installed_file=plugins_directory / "installed_plugins.json",
            manifest_file=marketplace_directory / ".claude-plugin/marketplace.json",
            accounts_file=data_directory / "accounts.json",
            settings_file=home / ".claude/settings.json",
            data_copy_directory=data_copy_directory,
            lock_file=data_copy_directory / "installer.lock",
        )


@dataclass(frozen=True)
class ManagedLayout:
    """Where the organization's copy lives; only its owner, root, may write it."""

    base_directory: Path
    owner_id: int
    group_id: int
    root_directory: Path
    root_manifest_file: Path
    root_manifest_temporary_file: Path
    settings_directory: Path
    settings_file: Path
    drop_in_directory: Path
    drop_in_file: Path
    drop_in_temporary_file: Path

    @classmethod
    def from_base(cls, base: Path, *, owner_id: int, group_id: int) -> "ManagedLayout":
        support = base / "Library/Application Support"
        root_directory = support / "ClaudeCodeCtx"
        settings_directory = support / "ClaudeCode"
        drop_in_directory = settings_directory / "managed-settings.d"
        drop_in_file = drop_in_directory / "50-ctx.json"
        manifest_file = root_directory / ".claude-plugin/marketplace.json"
        return cls(
            base_directory=base,
            owner_id=owner_id,
            group_id=group_id,
            root_directory=root_directory,
            root_manifest_file=manifest_file,
            root_manifest_temporary_file=manifest_file.with_name(
                f"{manifest_file.name}.new"
            ),
            settings_directory=settings_directory,
            settings_file=settings_directory / "managed-settings.json",
            drop_in_directory=drop_in_directory,
            drop_in_file=drop_in_file,
            # Claude Code skips hidden files, so a left-over one sets nothing.
            drop_in_temporary_file=drop_in_file.with_name(f".{drop_in_file.name}.new"),
        )
