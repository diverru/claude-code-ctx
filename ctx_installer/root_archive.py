import tarfile
from io import BytesIO
from pathlib import PurePosixPath

from ctx_installer.errors import InstallerError


class RootArchive:
    """The validated commit as root installs it: plain files and folders only."""

    def __init__(self, *, directories: list[str], files: dict[str, bytes]) -> None:
        self.directories = directories
        self.files = files

    @classmethod
    def from_git_archive(cls, archive: bytes) -> "RootArchive":
        directories: set[str] = set()
        files: dict[str, bytes] = {}
        try:
            with tarfile.open(fileobj=BytesIO(archive), mode="r:") as tar:
                for member in tar.getmembers():
                    name = cls._validate_name(member.name)
                    if member.isdir():
                        directories.add(name)
                    elif member.isreg():
                        files[name] = tar.extractfile(member).read()
                    else:
                        raise InstallerError(f"The plugin holds a link: {name}.")
        except tarfile.TarError as error:
            raise InstallerError(f"Cannot read the plugin archive: {error}.") from error
        for name in [*directories, *files]:
            for parent in PurePosixPath(name).parents:
                if parent.parts:
                    directories.add(str(parent))
        return cls(directories=sorted(directories), files=files)

    def build_tar(self) -> bytes:
        buffer = BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as tar:
            for name in self.directories:
                entry = self._build_entry(name, 0o755)
                entry.type = tarfile.DIRTYPE
                tar.addfile(entry)
            for name, content in sorted(self.files.items()):
                entry = self._build_entry(name, 0o644)
                entry.size = len(content)
                tar.addfile(entry, BytesIO(content))
        return buffer.getvalue()

    @classmethod
    def _build_entry(cls, name: str, mode: int) -> tarfile.TarInfo:
        entry = tarfile.TarInfo(name)
        entry.mode = mode
        entry.uname = "root"
        entry.gname = "wheel"
        return entry

    @classmethod
    def _validate_name(cls, name: str) -> str:
        path = PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or not path.parts:
            raise InstallerError(f"Unsafe name in the plugin archive: {name}.")
        return str(path)
