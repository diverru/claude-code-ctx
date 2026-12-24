import os

from ctx_installer.errors import UsageError


class AccountParser:
    """Turns account dir arguments into checked directory paths."""

    @classmethod
    def parse(cls, arguments: list[str]) -> list[str]:
        account_directories: list[str] = []
        for argument in arguments:
            directory = cls._parse_one(argument)
            cls._check_unique(directory, account_directories)
            account_directories.append(directory)
        return account_directories

    @classmethod
    def _parse_one(cls, argument: str) -> str:
        directory = argument
        while directory.endswith("/") and directory != "/":
            directory = directory[:-1]
        if not directory.startswith("/") or not os.path.isdir(directory):
            raise UsageError(f"Not an existing absolute directory: {directory}.")
        return directory

    @classmethod
    def _check_unique(cls, directory: str, seen: list[str]) -> None:
        for other in seen:
            if directory == other or os.path.samefile(directory, other):
                raise UsageError(f"Directory given twice: {directory}.")
