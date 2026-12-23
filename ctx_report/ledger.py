import json
import re
from pathlib import Path

from pydantic import ValidationError

from ctx_report.codes import SessionLedger
from ctx_report.records import (
    LEDGER_LINE,
    AfterRecord,
    CompactionRecord,
    RecallRecord,
)


class LedgerReader:
    """Reads the mod's ledger: `ledger/<session>.jsonl` and its later parts."""

    PART_SUFFIX = re.compile(r"(\.(\d+))?\.jsonl$")
    EVENTS = ("compaction", "after", "recall")

    def __init__(self, data_folder: Path) -> None:
        self.directory = data_folder / "ledger"

    def read_sessions(self) -> list[SessionLedger]:
        parts: dict[str, list[tuple[int, Path]]] = {}
        for path in self.directory.glob("*.jsonl"):
            match = LedgerReader.PART_SUFFIX.search(path.name)
            name = path.name[: match.start()]
            parts.setdefault(name, []).append((int(match.group(2) or 1), path))

        return [
            self._read_session(name, [path for _, path in sorted(paths)])
            for name, paths in sorted(parts.items())
        ]

    @classmethod
    def _read_session(cls, name: str, paths: list[Path]) -> SessionLedger:
        session = SessionLedger(session_id=name)
        for path in paths:
            for line in path.read_text(errors="replace").splitlines():
                cls._add_line(session, line)

        return session

    @classmethod
    def _add_line(cls, session: SessionLedger, line: str) -> None:
        if not line.strip():
            return
        try:
            data = json.loads(line)
            if not isinstance(data, dict) or data.get("event") not in cls.EVENTS:
                return
            record = LEDGER_LINE.validate_python(data)
        except (json.JSONDecodeError, ValidationError):
            session.unreadable_lines += 1
            return
        session.session_id = record.session_id
        if isinstance(record, CompactionRecord):
            session.compactions.append(record)
        elif isinstance(record, AfterRecord):
            session.first_requests[record.compaction_at] = record
        elif isinstance(record, RecallRecord):
            session.recalls.append(record)
