from typing import Any

from ctx_installer.documents import JsonObject
from ctx_installer.errors import InstallerError, UnreadableFileError
from ctx_installer.json_document import JsonDocument
from ctx_installer.records import AccountEntry, InstallLayout


class AccountsStore:
    """accounts.json of the plugin data folder: account dir to profile."""

    LABEL = "accounts.json"

    def __init__(self, layout: InstallLayout) -> None:
        self.layout = layout

    def validate_existing(self) -> None:
        if self.layout.accounts_file.exists():
            self._read()

    @staticmethod
    def build_mapping(accounts: list[AccountEntry]) -> dict[str, str]:
        return {account.directory: str(account.profile) for account in accounts}

    def write_merged(self, mapping: dict[str, str]) -> None:
        existing = self._read().root if self.layout.accounts_file.exists() else {}
        merged = self._build_merged(existing, mapping)
        JsonDocument.write(self.layout.accounts_file, merged, ".accounts.")

    def is_mapping_stored(self, mapping: dict[str, str]) -> bool:
        if not self.layout.accounts_file.exists():
            return False
        stored = self._read().root
        return self._build_merged(stored, mapping) == stored

    def read_mapping_lines(self, mapping: dict[str, str]) -> list[str]:
        stored = self._read().root
        for directory, profile in mapping.items():
            if directory not in stored or stored[directory] != profile:
                raise InstallerError(
                    "accounts.json does not hold the requested account mapping."
                )
        lines = []
        for key, value in stored.items():
            if key in mapping:
                lines.append(f"  {key} -> {value}")
        return lines

    @classmethod
    def _build_merged(
        cls, existing: dict[str, Any], mapping: dict[str, str]
    ) -> dict[str, Any]:
        merged: dict[str, Any] = {}
        # The mod matches a key after dropping trailing slashes, so a stale spelling goes.
        for key, value in existing.items():
            if key.rstrip("/") not in mapping:
                merged[key] = value
        merged.update(mapping)
        return merged

    def _read(self) -> JsonObject:
        try:
            return JsonDocument.read(
                self.layout.accounts_file, JsonObject, AccountsStore.LABEL
            )
        except UnreadableFileError:
            raise
        except InstallerError as error:
            raise InstallerError(
                f"{AccountsStore.LABEL} is not exactly one JSON object."
            ) from error
