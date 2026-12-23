import os

from ctx_installer.errors import InstallerError
from ctx_installer.records import AccountEntry, InstallLayout


class SharedLinkChecker:
    """Every account must use the plugins folder and settings.json of ~/.claude."""

    @classmethod
    def check(cls, accounts: list[AccountEntry], layout: InstallLayout) -> None:
        for account in accounts:
            if not cls._is_same_file(
                f"{account.directory}/plugins", layout.plugins_directory
            ):
                raise InstallerError(
                    f"Account {account.directory}: plugins is not the shared "
                    f"{layout.plugins_directory}."
                )
            if not cls._is_same_file(
                f"{account.directory}/settings.json", layout.settings_file
            ):
                raise InstallerError(
                    f"Account {account.directory}: settings.json is not the shared "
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
