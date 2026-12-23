import os
from pathlib import Path

from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import JsonObject, ManagedPolicyDocument
from ctx_installer.errors import InstallerError
from ctx_installer.json_document import JsonDocument
from ctx_installer.path_walker import PathWalker
from ctx_installer.records import AccountEntry, ManagedLayout


class ManagedPolicyChecker:
    """Refuses settings of others that would fight or silently replace the drop-in."""

    def __init__(self, layout: ManagedLayout) -> None:
        self.layout = layout

    def check(self, accounts: list[AccountEntry]) -> None:
        for account in accounts:
            self._check_remote_settings(
                Path(account.directory) / "remote-settings.json"
            )
        for path in self._list_policy_files():
            self._check_policy_file(path)

    @classmethod
    def _check_remote_settings(cls, path: Path) -> None:
        if not PathWalker.is_present(path):
            return
        settings = JsonDocument.read(path, JsonObject, str(path))
        if settings.root:
            raise InstallerError(
                f"{path} holds server-managed settings, and Claude Code then ignores "
                "the managed settings files of this Mac."
            )

    def _list_policy_files(self) -> list[Path]:
        files = []
        if PathWalker.is_present(self.layout.settings_file):
            files.append(self.layout.settings_file)
        directory = self.layout.drop_in_directory
        if not PathWalker.is_present(directory):
            return files
        for name in sorted(os.listdir(directory)):
            if name.startswith(".") or not name.endswith(".json"):
                continue
            path = directory / name
            if path != self.layout.drop_in_file:
                files.append(path)
        return files

    @classmethod
    def _check_policy_file(cls, path: Path) -> None:
        document = JsonDocument.read(path, ManagedPolicyDocument, str(path))
        if "prepend_plugins" in document.model_fields_set:
            raise InstallerError(f"{path} sets prependPlugins.")
        touched = []
        for plugin_id in [*document.append_plugins, *document.enabled_plugins]:
            if cls._is_touching(plugin_id):
                touched.append(plugin_id)
        for name in document.extra_marketplaces:
            if name.lower() == PluginIdentity.MARKETPLACE_NAME:
                touched.append(name)
        if touched:
            raise InstallerError(f"{path} already sets {', '.join(touched)}.")

    @classmethod
    def _is_touching(cls, plugin_id: str) -> bool:
        # Claude Code loads one hooks module per plugin name, whatever the marketplace.
        name, _, marketplace = plugin_id.lower().partition("@")
        return (
            name == PluginIdentity.PLUGIN_NAME
            or marketplace == PluginIdentity.MARKETPLACE_NAME
        )
