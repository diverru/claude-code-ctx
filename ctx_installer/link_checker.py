import os

from ctx_installer.errors import InstallerError
from ctx_installer.records import InstallLayout


class SharedLinkChecker:
    """Every account must use the plugins folder and settings.json of ~/.claude."""

    @classmethod
    def check(cls, account_directories: list[str], layout: InstallLayout) -> None:
        for directory in account_directories:
            if not cls._is_same_file(f"{directory}/plugins", layout.plugins_directory):
                raise InstallerError(
                    f"Account {directory}: plugins is not the shared "
                    f"{layout.plugins_directory}."
                )
            if not cls._is_same_file(
                f"{directory}/settings.json", layout.settings_file
            ):
                raise InstallerError(
                    f"Account {directory}: settings.json is not the shared "
                    f"{layout.settings_file}."
                )

    @classmethod
    def _is_same_file(
        cls, first: str | os.PathLike[str], second: str | os.PathLike[str]
    ) -> bool:
        try:
            return os.path.samefile(first, second)
        except OSError:
            return False
