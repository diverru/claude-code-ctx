import json
from typing import Any

from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import JsonObject
from ctx_installer.errors import InstallerError, UnreadableFileError
from ctx_installer.json_document import JsonDocument
from ctx_installer.path_walker import PathWalker
from ctx_installer.records import ManagedLayout


class DropInStore:
    """The one managed settings file this installer writes."""

    def __init__(self, layout: ManagedLayout) -> None:
        self.layout = layout

    @property
    def is_present(self) -> bool:
        path = self.layout.drop_in_file
        return path in PathWalker.walk(self.layout.base_directory, path)

    def build_text(self) -> str:
        return JsonDocument.build_text(self._build_value())

    def validate(self) -> None:
        if self.is_present and not self.is_current():
            raise InstallerError(
                f"{self.layout.drop_in_file} is not a file this installer writes."
            )

    def is_current(self) -> bool:
        try:
            document = JsonDocument.read(
                self.layout.drop_in_file, JsonObject, str(self.layout.drop_in_file)
            )
        except UnreadableFileError:
            raise
        except InstallerError:
            return False
        # Compared as text so that 1 does not pass for true.
        found = json.dumps(document.root, sort_keys=True)
        return found == json.dumps(self._build_value(), sort_keys=True)

    def _build_value(self) -> dict[str, Any]:
        source = {"source": "directory", "path": str(self.layout.root_directory)}
        return {
            "extraKnownMarketplaces": {
                PluginIdentity.MARKETPLACE_NAME: {"source": source}
            },
            "enabledPlugins": {PluginIdentity.PLUGIN_KEY: True},
            "prependPlugins": ["sec-default@builtin", PluginIdentity.PLUGIN_KEY],
        }
