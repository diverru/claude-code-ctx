from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from pathlib import Path

from ctx_report.records import (
    AfterRecord,
    CompactionRecord,
    ForkRecord,
    RecallRecord,
)


class Ttl(StrEnum):
    FIVE_MINUTES = "5m"
    HOUR = "1h"

    @property
    def seconds(self) -> int:
        return 3600 if self is Ttl.HOUR else 300


class ClaudeCompaction:
    """Claude Code's own compaction as hooks/cost.ts assumes it."""

    SUMMARY_INPUT = 3000
    SUMMARY_OUTPUT = 4500
    FIRST_READ = 25_000
    FIRST_WRITE = 70_000
    HISTORY = FIRST_READ + FIRST_WRITE


@dataclass(frozen=True, kw_only=True)
class Price:
    """US cents per million tokens."""

    input: int
    cache_read: int
    write_5m: int
    write_1h: int
    output: int

    def get_write_rate(self, ttl: Ttl) -> int:
        return self.write_1h if ttl is Ttl.HOUR else self.write_5m


@dataclass(frozen=True, kw_only=True)
class Request:
    time: datetime
    model: str
    read: int
    write: int
    write_1h: int
    ttl: Ttl


@dataclass(frozen=True, kw_only=True)
class ToolCall:
    name: str
    # The file of a Read or the command of a Bash, kept to compare and never printed.
    key: str | None


@dataclass(kw_only=True)
class Boundary:
    time: datetime
    uuid: str
    trigger: str
    # The requests, tool calls and API errors of the file that came before it.
    request_index: int
    call_index: int
    error_index: int
    # None: no summary followed, so core did not write this history.
    summary_chars: int | None = None


@dataclass(kw_only=True)
class Transcript:
    path: Path
    session_id: str
    requests: list[Request] = field(default_factory=list)
    calls: list[ToolCall] = field(default_factory=list)
    boundaries: list[Boundary] = field(default_factory=list)
    error_count: int = 0
    unreadable_rows: int = 0


@dataclass(frozen=True, kw_only=True)
class Window:
    """What a transcript holds between one compaction and the next."""

    previous: Request | None
    requests: list[Request]
    # Another compaction ended it: `requests` are all there will be.
    is_closed: bool
    size_before: int | None
    idle_seconds: int | None
    files_read: int
    files_read_again: int
    commands: int
    commands_again: int
    api_errors: int


@dataclass(frozen=True, kw_only=True)
class CostComparison:
    """Dollars for the same requests: as it was, with Claude's own, with none."""

    mod: float
    claude: float
    none: float


@dataclass(kw_only=True)
class SessionLedger:
    session_id: str
    compactions: list[CompactionRecord] = field(default_factory=list)
    # By the timestamp of their compaction line.
    first_requests: dict[str, AfterRecord] = field(default_factory=dict)
    recalls: list[RecallRecord] = field(default_factory=list)
    unreadable_lines: int = 0


@dataclass(kw_only=True)
class ModCompaction:
    session_id: str
    record: CompactionRecord
    transcript_path: Path | None = None
    boundary: Boundary | None = None
    window: Window | None = None
    costs: CostComparison | None = None
    # Why the costs or the window are missing.
    gap: str | None = None
    recall_count: int = 0
    recall_chars: int = 0
    # Later recalls of its session that name no compaction: any may be of this one.
    unnamed_recalls: int = 0
    first_request: AfterRecord | None = None
    fork: ForkRecord | None = None
    # A later compaction with no request in between carries its cost.
    is_folded: bool = False


@dataclass(frozen=True, kw_only=True)
class CoreCompaction:
    session_id: str
    transcript_path: Path
    boundary: Boundary
    window: Window


@dataclass(kw_only=True)
class Report:
    start: datetime
    end: datetime
    mod: list[ModCompaction] = field(default_factory=list)
    # Compactions whose edit did not stand.
    unchanged: list[ModCompaction] = field(default_factory=list)
    unnamed_recalls: int = 0
    unnamed_recall_chars: int = 0
    core: list[CoreCompaction] = field(default_factory=list)
    transcript_count: int = 0
    # Account folders whose transcripts could not be reached.
    bare_folders: list[Path] = field(default_factory=list)
    unreadable_rows: int = 0
    unreadable_lines: int = 0
