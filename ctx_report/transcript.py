from datetime import datetime
from pathlib import Path

from pydantic import ValidationError

from ctx_report.codes import Boundary, Request, ToolCall, Transcript, Ttl
from ctx_report.records import MessageRecord, TranscriptRow


class TranscriptReader:
    """The requests, tool calls, compactions and API errors of one main transcript."""

    # Rows with none of these hold nothing the report counts.
    MARKS = ('"assistant"', "compact_boundary", "isCompactSummary", '"api_error"')
    KEY_FIELDS = {"Read": "file_path", "Bash": "command"}
    # A summary is written with its boundary; a later compaction copies the row with its old time.
    SUMMARY_SECONDS = 10

    def __init__(self, path: Path) -> None:
        self.transcript = Transcript(path=path, session_id=path.stem)
        self.message_ids: set[str] = set()
        self.call_ids: set[str] = set()
        self.error_ids: set[str | None] = set()
        self.ttl = Ttl.HOUR

    def read(self) -> Transcript:
        with self.transcript.path.open(errors="replace") as lines:
            for line in lines:
                if any(mark in line for mark in TranscriptReader.MARKS):
                    self._add_row(line)

        return self.transcript

    def _add_row(self, line: str) -> None:
        try:
            row = TranscriptRow.model_validate_json(line)
        except ValidationError:
            self.transcript.unreadable_rows += 1
            return
        if row.is_sidechain or row.timestamp is None:
            return
        time = datetime.fromisoformat(row.timestamp)
        if row.subtype == "compact_boundary":
            self._add_boundary(row, time)
        elif row.is_compact_summary:
            self._add_summary(row.message, time)
        elif row.is_api_error or row.subtype == "api_error":
            self._add_error(row)
        elif row.type == "assistant" and row.message is not None:
            self._add_reply(row.message, time)

    def _add_boundary(self, row: TranscriptRow, time: datetime) -> None:
        if row.uuid is None or row.compact_metadata is None:
            self.transcript.unreadable_rows += 1
            return
        boundary = Boundary(
            time=time,
            uuid=row.uuid,
            trigger=row.compact_metadata.trigger,
            request_index=len(self.transcript.requests),
            call_index=len(self.transcript.calls),
            error_index=self.transcript.error_count,
        )
        self.transcript.boundaries.append(boundary)

    def _add_error(self, row: TranscriptRow) -> None:
        key = row.message.id if row.message and row.message.id else row.uuid
        if key not in self.error_ids:
            self.error_ids.add(key)
            self.transcript.error_count += 1

    def _add_summary(self, message: MessageRecord | None, time: datetime) -> None:
        if not self.transcript.boundaries or message is None:
            return
        since = (self.transcript.boundaries[-1].time - time).total_seconds()
        if since > TranscriptReader.SUMMARY_SECONDS:
            return
        content = message.content or ""
        if not isinstance(content, str):
            content = "".join(block.text or "" for block in content)
        self.transcript.boundaries[-1].summary_chars = len(content)

    def _add_reply(self, message: MessageRecord, time: datetime) -> None:
        if message.model == "<synthetic>":
            return
        self._add_calls(message)
        # One response is several rows with one id and one usage; a compaction copies rows.
        if message.id is None or message.id in self.message_ids:
            return
        if message.usage is None or message.model is None:
            return
        self.message_ids.add(message.id)
        usage = message.usage
        write = usage.cache_creation_input_tokens or 0
        split = usage.cache_creation
        write_1h = (split.ephemeral_1h_input_tokens or 0) if split else None
        if write_1h:
            self.ttl = Ttl.HOUR
        elif split and split.ephemeral_5m_input_tokens:
            self.ttl = Ttl.FIVE_MINUTES
        if write_1h is None:
            write_1h = write if self.ttl is Ttl.HOUR else 0
        self.transcript.requests.append(
            Request(
                time=time,
                model=message.model,
                read=usage.cache_read_input_tokens or 0,
                write=write,
                write_1h=write_1h,
                ttl=self.ttl,
            )
        )

    def _add_calls(self, message: MessageRecord) -> None:
        if not isinstance(message.content, list):
            return
        for block in message.content:
            if block.type != "tool_use" or block.id is None or block.name is None:
                continue
            if block.id in self.call_ids:
                continue
            self.call_ids.add(block.id)
            key = (block.input or {}).get(
                TranscriptReader.KEY_FIELDS.get(block.name, "")
            )
            call = ToolCall(name=block.name, key=key if isinstance(key, str) else None)
            self.transcript.calls.append(call)
