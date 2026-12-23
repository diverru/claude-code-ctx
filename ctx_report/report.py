from datetime import datetime
from pathlib import Path

from ctx_report.codes import (
    Boundary,
    CoreCompaction,
    ModCompaction,
    Report,
    SessionLedger,
    Transcript,
    Window,
)
from ctx_report.cost_model import CostModel
from ctx_report.ledger import LedgerReader
from ctx_report.records import CompactionRecord
from ctx_report.transcript import TranscriptReader
from ctx_report.window import WindowAnalyzer


class ReportBuilder:
    """Joins the mod's ledger with the transcripts of the period."""

    # The ledger line is written just before the boundary it belongs to.
    MATCH_SECONDS = 120

    def __init__(self, *, data_folder: Path, account_folders: list[Path]) -> None:
        self.ledger = LedgerReader(data_folder)
        self.account_folders = account_folders
        self.transcripts: dict[Path, Transcript] = {}

    def build(self, *, start: datetime, end: datetime) -> Report:
        report = Report(start=start, end=end)
        for folder in self.account_folders:
            if not (folder / "projects").is_dir():
                report.bare_folders.append(folder)
        for path in self._find_transcripts(start):
            self._read_transcript(path)
        matched: set[str] = set()
        for session in self.ledger.read_sessions():
            report.unreadable_lines += session.unreadable_lines
            self._add_session(report, session, matched)
        self._add_core(report)
        report.transcript_count = len(self.transcripts)
        for transcript in self.transcripts.values():
            report.unreadable_rows += transcript.unreadable_rows

        return report

    def _find_transcripts(self, start: datetime) -> list[Path]:
        """Main transcripts only: subagents keep theirs in folders below the session's."""
        paths: set[Path] = set()
        for folder in self.account_folders:
            for path in folder.glob("projects/*/*.jsonl"):
                if path.stat().st_mtime >= start.timestamp():
                    paths.add(path.resolve())

        return sorted(paths)

    def _read_transcript(self, path: Path) -> Transcript:
        if path not in self.transcripts:
            self.transcripts[path] = TranscriptReader(path).read()

        return self.transcripts[path]

    def _add_session(
        self, report: Report, session: SessionLedger, matched: set[str]
    ) -> None:
        # Earlier compactions are measured only where a later one in the period may
        # carry their cost: their transcripts are not read otherwise.
        is_recent = self._has_standing_since(session, report.start)
        waiting: list[ModCompaction] = []
        for record in session.compactions:
            is_standing = self._is_standing(record)
            compaction = self._build_compaction(session, record)
            if record.is_summarized:
                waiting.clear()
            if is_standing and is_recent:
                self._measure(compaction, matched, waiting)
            if datetime.fromisoformat(record.timestamp) < report.start:
                continue
            (report.mod if is_standing else report.unchanged).append(compaction)
        self._add_unnamed_recalls(report, session)

    @classmethod
    def _is_standing(cls, record: CompactionRecord) -> bool:
        return record.outcome == "stands" and record.trigger != "precompute"

    @classmethod
    def _has_standing_since(cls, session: SessionLedger, start: datetime) -> bool:
        for record in session.compactions:
            if datetime.fromisoformat(record.timestamp) < start:
                continue
            if cls._is_standing(record):
                return True

        return False

    @classmethod
    def _build_compaction(
        cls, session: SessionLedger, record: CompactionRecord
    ) -> ModCompaction:
        compaction = ModCompaction(
            session_id=session.session_id,
            record=record,
            first_request=session.first_requests.get(record.timestamp),
            fork=record.fork,
        )
        time = datetime.fromisoformat(record.timestamp)
        for recall in session.recalls:
            if recall.compaction_at is None:
                if datetime.fromisoformat(recall.timestamp) >= time:
                    compaction.unnamed_recalls += 1
            elif recall.compaction_at == record.timestamp:
                compaction.recall_count += 1
                compaction.recall_chars += recall.returned_chars

        return compaction

    @classmethod
    def _add_unnamed_recalls(cls, report: Report, session: SessionLedger) -> None:
        for recall in session.recalls:
            if recall.compaction_at is not None:
                continue
            if datetime.fromisoformat(recall.timestamp) >= report.start:
                report.unnamed_recalls += 1
                report.unnamed_recall_chars += recall.returned_chars

    def _measure(
        self,
        compaction: ModCompaction,
        matched: set[str],
        waiting: list[ModCompaction],
    ) -> None:
        record = compaction.record
        found = self._find_boundary(record, matched)
        if found is None:
            compaction.gap = "no transcript or compaction boundary found"
            waiting.clear()
            return
        transcript, boundary = found
        matched.add(boundary.uuid)
        compaction.transcript_path = transcript.path
        compaction.boundary = boundary
        compaction.window = WindowAnalyzer.build_window(transcript, boundary)
        window = compaction.window
        if waiting and not self._is_next(waiting[-1], transcript, boundary):
            waiting.clear()
        earlier = waiting.copy()
        waiting.clear()
        if not window.requests:
            waiting.extend([*earlier, compaction])
        if window.previous is None:
            compaction.gap = "no request before it in the transcript"
            return
        for other in earlier:
            other.is_folded = True
            other.costs = None
        self._add_costs(compaction, [*earlier, compaction])

    @classmethod
    def _is_next(
        cls, earlier: ModCompaction, transcript: Transcript, boundary: Boundary
    ) -> bool:
        """No other compaction, of Claude Code's own either, lies between the two."""
        if earlier.transcript_path != transcript.path:
            return False
        index = transcript.boundaries.index(earlier.boundary)

        return transcript.boundaries.index(boundary) == index + 1

    @classmethod
    def _add_costs(cls, compaction: ModCompaction, group: list[ModCompaction]) -> None:
        forks = []
        saved_chars = 0
        for other in group:
            if other.fork is None:
                compaction.gap = "the fork's usage is not recorded"
                return
            forks.append(other.fork)
            saved_chars += other.record.saved_chars
        window = compaction.window
        # The first one's fork says what the cache still held, and when.
        first = group[0]
        compaction.costs = CostModel.get_costs(
            previous=window.previous,
            requests=window.requests,
            forks=forks,
            saved_chars=saved_chars,
            idle_seconds=cls._get_idle_seconds(first.record, first.window),
            first_request=compaction.first_request,
        )
        if compaction.costs is None:
            compaction.gap = "no price for the model"

    @classmethod
    def _get_idle_seconds(cls, record: CompactionRecord, window: Window) -> int:
        """Up to the start of the fork: the boundary comes after its answer."""
        if record.idle_seconds is not None:
            return record.idle_seconds

        return window.idle_seconds - round((record.fork_milliseconds or 0) / 1000)

    def _find_boundary(
        self, record: CompactionRecord, matched: set[str]
    ) -> tuple[Transcript, Boundary] | None:
        if not record.transcript_path:
            return None
        path = Path(record.transcript_path)
        if not path.is_file():
            return None
        transcript = self._read_transcript(path.resolve())
        time = datetime.fromisoformat(record.timestamp)
        nearest = None
        distance = float(ReportBuilder.MATCH_SECONDS)
        for boundary in transcript.boundaries:
            if boundary.summary_chars is not None or boundary.uuid in matched:
                continue
            seconds = abs((boundary.time - time).total_seconds())
            if seconds <= distance:
                nearest, distance = boundary, seconds

        return (transcript, nearest) if nearest else None

    def _add_core(self, report: Report) -> None:
        # A resumed or forked session repeats the earlier boundaries in its own file.
        seen: set[str] = set()
        for transcript in self.transcripts.values():
            for boundary in transcript.boundaries:
                if boundary.summary_chars is None or boundary.uuid in seen:
                    continue
                seen.add(boundary.uuid)
                if boundary.time < report.start:
                    continue
                compaction = CoreCompaction(
                    session_id=transcript.session_id,
                    transcript_path=transcript.path,
                    boundary=boundary,
                    window=WindowAnalyzer.build_window(transcript, boundary),
                )
                report.core.append(compaction)
        report.core.sort(key=lambda compaction: compaction.boundary.time)
