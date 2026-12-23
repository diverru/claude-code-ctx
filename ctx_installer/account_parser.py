import os

from ctx_installer.codes import ProfileName
from ctx_installer.errors import UsageError
from ctx_installer.records import AccountEntry


class AccountParser:
    """Turns `<profile>=<account dir>` arguments into checked account entries."""

    @classmethod
    def parse(cls, assignments: list[str]) -> list[AccountEntry]:
        accounts: list[AccountEntry] = []
        for assignment in assignments:
            account = cls._parse_one(assignment)
            cls._check_unique(account, accounts)
            accounts.append(account)
        return accounts

    @classmethod
    def _parse_one(cls, assignment: str) -> AccountEntry:
        profile_text, separator, directory = assignment.partition("=")
        if not separator:
            raise UsageError(f"Argument is not <profile>=<dir>: {assignment}.")
        try:
            profile = ProfileName(profile_text)
        except ValueError as error:
            raise UsageError(f"Unknown profile: {profile_text}.") from error
        while directory.endswith("/") and directory != "/":
            directory = directory[:-1]
        if not directory.startswith("/") or not os.path.isdir(directory):
            raise UsageError(f"Not an existing absolute directory: {directory}.")
        if os.path.realpath(directory) != directory:
            raise UsageError(f"Not the physical path of the directory: {directory}.")
        return AccountEntry(profile=profile, directory=directory)

    @classmethod
    def _check_unique(cls, account: AccountEntry, seen: list[AccountEntry]) -> None:
        for other in seen:
            if account.profile == other.profile:
                raise UsageError(f"Profile given twice: {account.profile}.")
            if account.directory == other.directory or os.path.samefile(
                account.directory, other.directory
            ):
                raise UsageError(f"Directory given twice: {account.directory}.")
