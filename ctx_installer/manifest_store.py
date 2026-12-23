from pathlib import Path
from typing import Any

from pydantic import ConfigDict, TypeAdapter, ValidationError

from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import ExistingManifest
from ctx_installer.errors import InstallerError, UnreadableFileError
from ctx_installer.json_document import JsonDocument
from ctx_installer.stage import StageDirectory


class ManifestStore:
    """The marketplace manifest that names the current stage."""

    def __init__(self, *, marketplace_directory: Path, manifest_file: Path) -> None:
        self.marketplace_directory = marketplace_directory
        self.manifest_file = manifest_file

    def read_previous_stage(self) -> StageDirectory | None:
        if not self.manifest_file.exists():
            return None
        try:
            manifest = self._read()
        except UnreadableFileError:
            raise
        except InstallerError as error:
            raise InstallerError(
                f"Existing marketplace manifest is not the ctx-only "
                f"{PluginIdentity.MARKETPLACE_NAME} manifest: {error}"
            ) from error
        try:
            source = TypeAdapter(str, config=ConfigDict(strict=True)).validate_python(
                manifest.plugins[0].source
            )
        except ValidationError:
            return None
        return StageDirectory.from_source(self.marketplace_directory, source)

    def write(self, stage: StageDirectory) -> None:
        JsonDocument.write(self.manifest_file, self.build_value(stage), ".market.")

    def read_text(self) -> str | None:
        if not self.manifest_file.exists():
            return None
        return self.manifest_file.read_text(encoding="utf-8")

    def restore(self, text: str | None) -> None:
        if text is None:
            self.manifest_file.unlink(missing_ok=True)
            return
        JsonDocument.write_text(self.manifest_file, text, ".market.")

    @staticmethod
    def build_value(stage: StageDirectory) -> dict[str, Any]:
        return {
            "name": PluginIdentity.MARKETPLACE_NAME,
            "owner": {"name": "local"},
            "plugins": [
                {
                    "name": PluginIdentity.PLUGIN_NAME,
                    "source": stage.source_reference,
                    "description": "Context tools",
                }
            ],
        }

    def is_stage_in_use(self, stage: StageDirectory) -> bool:
        # An unreadable manifest keeps the stage: it may be the one the manifest names.
        if not self.manifest_file.exists():
            return False
        try:
            manifest = self._read()
        except InstallerError:
            return True
        return manifest.plugins[0].source == stage.source_reference

    def _read(self) -> ExistingManifest:
        return JsonDocument.read(
            self.manifest_file, ExistingManifest, "marketplace.json"
        )
