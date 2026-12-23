import os
import tempfile
from pathlib import Path

from ctx_installer.claude_client import ClaudeClient
from ctx_installer.manifest_store import ManifestStore
from ctx_installer.plugin_source import PluginSource
from ctx_installer.records import PreparedRelease
from ctx_installer.stage import StageDirectory


class ReleasePreparer:
    """Pins one commit of the mod and validates it before anything is removed."""

    def __init__(self, *, source: PluginSource, claude: ClaudeClient) -> None:
        self.source = source
        self.claude = claude

    def read(self) -> PreparedRelease:
        release = self.source.fetch_release()
        archive = self.source.read_archive(release)
        return PreparedRelease(release=release, archive=archive)

    def validate(self, prepared: PreparedRelease) -> str:
        """Validates a throwaway marketplace and returns the name of its version."""
        with tempfile.TemporaryDirectory() as directory:
            marketplace = Path(os.path.realpath(directory))
            stage = StageDirectory.create(marketplace, prepared.release.version)
            stage.extract(prepared.archive)
            stage.validate_manifest(prepared.release)
            self.claude.run(["plugin", "validate", str(stage.path)])
            manifest_file = marketplace / ".claude-plugin/marketplace.json"
            manifest_file.parent.mkdir()
            ManifestStore(
                marketplace_directory=marketplace, manifest_file=manifest_file
            ).write(stage)
            self.claude.run(["plugin", "validate", str(marketplace)])
            return stage.name
