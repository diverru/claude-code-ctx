import os
from collections.abc import Iterator
from pathlib import Path

from ctx_installer.errors import InstallerError


class PathWalker:
    """Looks at paths so that only a missing entry counts as absent."""

    @staticmethod
    def is_present(path: Path) -> bool:
        """Any other failure to look, such as EACCES or ENOTDIR, is raised."""
        try:
            os.lstat(path)
        except FileNotFoundError:
            return False
        return True

    @staticmethod
    def stop_walk(error: OSError) -> None:
        """For os.walk, which otherwise skips a folder it cannot list."""
        raise error

    @classmethod
    def walk(cls, base: Path, path: Path) -> Iterator[Path]:
        """Yields the existing steps from base to path; each folder must be listable."""
        step = base
        yield step
        for part in path.relative_to(base).parts:
            cls._validate_folder(step)
            step = step / part
            if not cls.is_present(step):
                return
            yield step
        if step.is_dir():
            cls._validate_folder(step)

    @classmethod
    def _validate_folder(cls, path: Path) -> None:
        try:
            os.listdir(path)
        except OSError as error:
            raise InstallerError(
                f"{path} is not a folder that can be listed: {error.strerror}."
            ) from error
