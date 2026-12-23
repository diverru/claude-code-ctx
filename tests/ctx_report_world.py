"""A synthetic plugin data folder and account folder for the report's tests."""

import json
from datetime import datetime, timedelta
from pathlib import Path

from ctx_report.command import ReportCommand

OPUS = "claude-opus-5-5"


class ReportWorld:
    def __init__(self, root: Path) -> None:
        self.data_folder = root / "data"
        self.account_folder = root / "account"
        self.projects = self.account_folder / "projects" / "project"
        self.projects.mkdir(parents=True)
        (self.data_folder / "ledger").mkdir(parents=True)
        self.now = datetime.now().astimezone()
        self.start = self.now - timedelta(hours=5)
        self.rows = 0

    def get_time(self, minutes: float) -> str:
        return (self.start + timedelta(minutes=minutes)).isoformat()

    def build_reply(
        self,
        minutes: float,
        *,
        read: int,
        write: int,
        calls: list[tuple[str, dict]] | None = None,
        model: str = OPUS,
    ) -> dict:
        self.rows += 1
        content = [
            {"type": "tool_use", "id": f"call{self.rows}-{index}", "name": name}
            | {"input": given}
            for index, (name, given) in enumerate(calls or [])
        ]

        return {
            "type": "assistant",
            "timestamp": self.get_time(minutes),
            "uuid": f"row{self.rows}",
            "message": {
                "id": f"message{self.rows}",
                "model": model,
                "content": content or [{"type": "text", "text": "SECRET-REPLY"}],
                "usage": {
                    "cache_read_input_tokens": read,
                    "cache_creation_input_tokens": write,
                    "cache_creation": {"ephemeral_1h_input_tokens": write},
                },
            },
        }

    def build_boundary(self, minutes: float, *, trigger: str = "auto") -> dict:
        self.rows += 1

        return {
            "type": "system",
            "subtype": "compact_boundary",
            "timestamp": self.get_time(minutes),
            "uuid": f"row{self.rows}",
            "compactMetadata": {"trigger": trigger, "preTokens": 1},
        }

    def build_summary(self, minutes: float, characters: int) -> dict:
        self.rows += 1

        return {
            "type": "user",
            "timestamp": self.get_time(minutes),
            "uuid": f"row{self.rows}",
            "isCompactSummary": True,
            "message": {"content": "S" * characters},
        }

    def write_transcript(self, session_id: str, rows: list[dict]) -> Path:
        path = self.projects / f"{session_id}.jsonl"
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))

        return path

    def build_compaction(
        self, minutes: float, path: Path, **fields: object
    ) -> dict[str, object]:
        return {
            "event": "compaction",
            "timestamp": self.get_time(minutes),
            "sessionId": path.stem,
            "transcriptPath": str(path),
            "trigger": "auto",
            "outcome": "stands",
            "isSummarized": False,
            "offered": 9,
            "hidden": 1,
            "savedChars": 564_000,
            "fork": {
                "input": 0,
                "cacheRead": 433_000,
                "cacheWrite": 2000,
                "output": 3000,
            },
        } | fields

    def write_ledger(self, session_id: str, lines: list[dict]) -> None:
        path = self.data_folder / "ledger" / f"{session_id}.jsonl"
        path.write_text("".join(json.dumps(line) + "\n" for line in lines))

    def run(self, *arguments: str) -> str:
        return ReportCommand(now=self.now).build_text(
            [*arguments, str(self.data_folder), str(self.account_folder)]
        )

    def list_files(self) -> dict[str, bytes]:
        return {
            str(path): path.read_bytes()
            for folder in (self.data_folder, self.account_folder)
            for path in folder.rglob("*")
            if path.is_file()
        }
