import re
import shutil
import tarfile
import tempfile
from io import BytesIO
from pathlib import Path

from ctx_installer.codes import PluginIdentity
from ctx_installer.documents import PluginManifest
from ctx_installer.errors import InstallerError
from ctx_installer.json_document import JsonDocument
from ctx_installer.records import PluginRelease


class StageDirectory:
    """A copy of the mod in the marketplace, marked as created by this installer."""

    def __init__(self, path: Path) -> None:
        self.path = path

    @classmethod
    def create(cls, marketplace_directory: Path, version: str) -> "StageDirectory":
        path = Path(
            tempfile.mkdtemp(prefix=f"ctx-{version}.", dir=marketplace_directory)
        )
        stage = cls(path)
        try:
            stage.marker.touch()
        except BaseException:
            stage.remove()
            raise
        return stage

    @classmethod
    def from_source(
        cls, marketplace_directory: Path, source: str
    ) -> "StageDirectory | None":
        if not source.startswith("./"):
            return None
        name = source[2:]
        if re.fullmatch(r"ctx-[^/]+\.[A-Za-z0-9_]{8}", name) is None:
            return None
        return cls(marketplace_directory / name)

    @property
    def name(self) -> str:
        return self.path.name

    @property
    def source_reference(self) -> str:
        return f"./{self.name}"

    @property
    def marker(self) -> Path:
        return self.path.with_name(self.name + ".ctx-installer")

    def extract(self, archive: bytes) -> None:
        try:
            with tarfile.open(fileobj=BytesIO(archive), mode="r:") as tar:
                tar.extractall(self.path, filter="data")
        except (tarfile.TarError, OSError) as error:
            raise InstallerError(
                f"Cannot extract the plugin archive: {error}."
            ) from error

    def validate_manifest(self, release: PluginRelease) -> None:
        message = f"Archived plugin.json is not ctx {release.version}."
        try:
            manifest = JsonDocument.read(
                self.path / PluginIdentity.PLUGIN_MANIFEST_PATH,
                PluginManifest,
                "plugin.json",
            )
        except InstallerError as error:
            raise InstallerError(message) from error
        if (
            manifest.name != PluginIdentity.PLUGIN_NAME
            or manifest.version != release.version
        ):
            raise InstallerError(message)

    def remove(self) -> None:
        try:
            shutil.rmtree(self.path)
        except FileNotFoundError:
            pass
        self.marker.unlink(missing_ok=True)

    def remove_previous(self, current: "StageDirectory") -> None:
        is_owned_directory = (
            self.path.is_dir() and not self.path.is_symlink() and self.marker.is_file()
        )
        if is_owned_directory and self.path != current.path:
            self.remove()
