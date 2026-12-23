import os
import stat
from pathlib import Path

from ctx_installer.errors import InstallerError
from ctx_installer.manifest_store import ManifestStore
from ctx_installer.path_walker import PathWalker
from ctx_installer.records import ManagedLayout
from ctx_installer.root_archive import RootArchive
from ctx_installer.root_path_checker import RootPathChecker
from ctx_installer.stage import StageDirectory


class RootStore:
    """The root-owned marketplace, read without privileges."""

    def __init__(self, *, layout: ManagedLayout, path_checker: RootPathChecker) -> None:
        self.layout = layout
        self.path_checker = path_checker
        self.manifest_store = ManifestStore(
            marketplace_directory=layout.root_directory,
            manifest_file=layout.root_manifest_file,
        )

    @property
    def is_present(self) -> bool:
        return PathWalker.is_present(self.layout.root_directory)

    def read_stages(self) -> list[StageDirectory]:
        """Lists the versions in the folder, which must hold nothing but our own."""
        self.path_checker.check(self.layout.root_manifest_file)
        if not self.is_present:
            return []
        manifest_directory = self.layout.root_manifest_file.parent
        if PathWalker.is_present(manifest_directory):
            own = {
                self.layout.root_manifest_file,
                self.layout.root_manifest_temporary_file,
            }
            for path in manifest_directory.iterdir():
                if path not in own:
                    raise InstallerError(f"{path} is not of this installer.")
        # No manifest is what an interrupted first install leaves.
        manifest_file = self.layout.root_manifest_file
        if (
            PathWalker.is_present(manifest_file)
            and self.manifest_store.read_previous_stage() is None
        ):
            raise InstallerError(
                f"{manifest_file} does not name a version of this installer."
            )
        stages = []
        for path in sorted(self.layout.root_directory.iterdir()):
            if path == manifest_directory:
                continue
            self.path_checker.check(path)
            stage = StageDirectory.from_source(
                self.layout.root_directory, f"./{path.name}"
            )
            if stage is None or not path.is_dir():
                raise InstallerError(f"{path} is not of this installer.")
            stages.append(stage)
        return stages

    def is_manifest_naming(self, stage: StageDirectory) -> bool:
        try:
            named = self.manifest_store.read_previous_stage()
        except InstallerError:
            return False
        return named is not None and named.path == stage.path

    @classmethod
    def list_files(cls, directory: Path) -> list[Path]:
        files = []
        for current, _, names in os.walk(directory, onerror=PathWalker.stop_walk):
            files.extend(Path(current) / name for name in names)
        return sorted(files)

    def get_differences(self, stage: StageDirectory, archive: RootArchive) -> list[str]:
        expected: dict[Path, bytes | None] = {stage.path: None}
        for name in archive.directories:
            expected[stage.path / name] = None
        for name, content in archive.files.items():
            expected[stage.path / name] = content
        found = {stage.path}
        for current, directories, files in os.walk(stage.path):
            found.update(Path(current) / name for name in [*directories, *files])
        differences = [f"Missing: {path}" for path in sorted(set(expected) - found)]
        differences += [f"Unexpected: {path}" for path in sorted(found - set(expected))]
        for path in sorted(found & set(expected)):
            if not self.is_sealed(path, expected[path]):
                differences.append(f"Wrong content, owner or mode: {path}")
        return differences

    def is_sealed(self, path: Path, content: bytes | None) -> bool:
        """A folder when content is None, else a file with exactly these bytes."""
        try:
            status = os.lstat(path)
        except FileNotFoundError:
            return False
        owner = (status.st_uid, status.st_gid)
        if owner != (self.layout.owner_id, self.layout.group_id):
            return False
        if content is None:
            return status.st_mode == stat.S_IFDIR | 0o755
        return status.st_mode == stat.S_IFREG | 0o644 and path.read_bytes() == content
