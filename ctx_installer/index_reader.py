from pathlib import Path

from pydantic import ValidationError

from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import (
    InstalledPlugin,
    InstalledPluginIndex,
    JsonObject,
    KnownMarketplace,
)
from ctx_installer.errors import InstallerError
from ctx_installer.json_document import JsonDocument
from ctx_installer.records import IndexState, InstallLayout


class PluginIndexReader:
    """Reads the engine's marketplace and plugin indexes; a missing file is empty."""

    EMPTY_INSTALLED = '{"version": 2, "plugins": {}}'

    @classmethod
    def read(
        cls,
        layout: InstallLayout,
        *,
        other_source: Path | None = None,
        is_managed_record_allowed: bool = False,
    ) -> IndexState:
        known = JsonDocument.read(
            path=layout.known_file,
            model=JsonObject,
            label="known_marketplaces.json",
            default_text="{}",
        )
        installed = cls.read_installed(layout)
        source_path = cls._get_source_path(known)
        allowed_paths = [None, str(layout.marketplace_directory)]
        if other_source is not None:
            allowed_paths.append(str(other_source))
        if source_path not in allowed_paths:
            raise InstallerError(
                f"Different {PluginIdentity.MARKETPLACE_NAME} marketplace: {source_path}."
            )
        user_entry = cls.get_user_entry(
            installed, is_managed_record_allowed=is_managed_record_allowed
        )
        has_managed_record = any(
            entry.scope == "managed" for entry in installed.plugins.ctx_plugins
        )
        return IndexState(
            known_source_path=source_path,
            has_user_plugin=user_entry is not None,
            has_managed_record=has_managed_record,
            marketplace_plugin_ids=cls._list_marketplace_ids(installed),
        )

    @staticmethod
    def validate_marketplace_records(index: IndexState, allowed: list[str]) -> None:
        """Removing the marketplace deletes the data of every plugin recorded from it."""
        left = []
        for key in index.marketplace_plugin_ids:
            if key not in allowed:
                left.append(key)
        if left:
            raise InstallerError(
                f"installed_plugins.json records {', '.join(left)}: removing the "
                f"{PluginIdentity.MARKETPLACE_NAME} marketplace would delete its data."
            )

    @classmethod
    def read_installed(cls, layout: InstallLayout) -> InstalledPluginIndex:
        return JsonDocument.read(
            path=layout.installed_file,
            model=InstalledPluginIndex,
            label="installed_plugins.json",
            default_text=PluginIndexReader.EMPTY_INSTALLED,
        )

    @classmethod
    def _list_marketplace_ids(cls, installed: InstalledPluginIndex) -> list[str]:
        keys = list(installed.plugins.model_extra)
        if "ctx_plugins" in installed.plugins.model_fields_set:
            keys.append(PluginIdentity.PLUGIN_KEY)
        ids = []
        for key in sorted(keys):
            if key.endswith(f"@{PluginIdentity.MARKETPLACE_NAME}"):
                ids.append(key)
        return ids

    @classmethod
    def _get_source_path(cls, known: JsonObject) -> str | None:
        entry = known.root.get(PluginIdentity.MARKETPLACE_NAME)
        if entry is None:
            return None
        try:
            return KnownMarketplace.model_validate(entry).source.path
        except ValidationError as error:
            raise InstallerError(
                f"Unexpected {PluginIdentity.MARKETPLACE_NAME} source."
            ) from error

    @classmethod
    def get_user_entry(
        cls, installed: InstalledPluginIndex, *, is_managed_record_allowed: bool = False
    ) -> InstalledPlugin | None:
        entries = installed.plugins.ctx_plugins
        if is_managed_record_allowed:
            unmanaged = []
            for entry in entries:
                if entry.scope != "managed":
                    unmanaged.append(entry)
            entries = unmanaged
        if not entries:
            return None
        if len(entries) == 1 and entries[0].scope == "user":
            return entries[0]
        raise InstallerError(f"Unexpected {PluginIdentity.PLUGIN_NAME} plugin scope.")
