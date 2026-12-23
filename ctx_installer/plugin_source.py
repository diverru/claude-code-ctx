from pathlib import Path

from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import PluginManifest
from ctx_installer.errors import CommandError, InstallerError
from ctx_installer.json_document import JsonDocument
from ctx_installer.records import PluginRelease
from ctx_installer.runner import CommandRunner


class PluginSource:
    """The mod as committed on origin/main."""

    MOD_PATH = "ctx"

    def __init__(self, *, runner: CommandRunner, repository: Path) -> None:
        self.runner = runner
        self.repository = repository

    def fetch_release(self) -> PluginRelease:
        self._run_git(["fetch", "-q", "origin", "main"])
        commit = self._get_git_text(["rev-parse", "FETCH_HEAD"]).strip()
        short_commit = self._get_git_text(["rev-parse", "--short", commit]).strip()
        reference = (
            f"{commit}:{PluginSource.MOD_PATH}/{PluginIdentity.PLUGIN_MANIFEST_PATH}"
        )
        try:
            self._run_git(["cat-file", "-e", reference])
        except CommandError as error:
            raise InstallerError(
                f"origin/main has no {PluginSource.MOD_PATH}/"
                f"{PluginIdentity.PLUGIN_MANIFEST_PATH}."
            ) from error
        text = self._get_git_text(["show", reference])
        manifest = JsonDocument.parse(
            text, PluginManifest, "plugin.json of origin/main"
        )
        if manifest.name != PluginIdentity.PLUGIN_NAME:
            raise InstallerError(f"Unexpected plugin name: {manifest.name}.")
        return PluginRelease(
            commit=commit, short_commit=short_commit, version=manifest.version
        )

    def read_archive(self, release: PluginRelease) -> bytes:
        return self._run_git(["archive", f"{release.commit}:{PluginSource.MOD_PATH}"])

    def _run_git(self, arguments: list[str]) -> bytes:
        return self.runner.capture(["git", "-C", str(self.repository), *arguments])

    def _get_git_text(self, arguments: list[str]) -> str:
        try:
            return self._run_git(arguments).decode()
        except UnicodeDecodeError as error:
            raise InstallerError(
                f"Git output of {arguments[0]} is not UTF-8 text."
            ) from error
