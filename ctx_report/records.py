from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter


class ExternalRecord(BaseModel):
    """A row another program writes: it adds fields over its versions, so they are ignored."""

    model_config = ConfigDict(strict=True, extra="ignore")


class ForkRecord(ExternalRecord):
    input: int
    cache_read: int = Field(alias="cacheRead")
    cache_write: int = Field(alias="cacheWrite")
    output: int


class KindCharsRecord(ExternalRecord):
    steps: int
    tool_outputs: int = Field(alias="toolOutputs")
    tool_inputs: int = Field(alias="toolInputs")
    user_text: int = Field(alias="userText")
    reports: int = 0
    notes: int
    state: int


class LedgerLine(ExternalRecord):
    timestamp: str
    session_id: str = Field(alias="sessionId")


class CompactionRecord(LedgerLine):
    event: Literal["compaction"]
    transcript_path: str = Field(alias="transcriptPath")
    trigger: str
    outcome: str
    is_summarized: bool | None = Field(None, alias="isSummarized")
    hidden: int
    saved_chars: int = Field(alias="savedChars")
    offered: int
    cuts: int | None = None
    cut_steps: int | None = Field(None, alias="cutSteps")
    cut_reports: int = Field(0, alias="cutReports")
    note_chars: int | None = Field(None, alias="noteChars")
    proposed_cuts: int | None = Field(None, alias="proposedCuts")
    dropped_cuts: int | None = Field(None, alias="droppedCuts")
    context_tokens: int | None = Field(None, alias="contextTokens")
    window: int | None = None
    fork: ForkRecord | None = None
    fork_milliseconds: int | None = Field(None, alias="forkMilliseconds")
    size_before: int | None = Field(None, alias="sizeBefore")
    idle_seconds: int | None = Field(None, alias="idleSeconds")
    chars_before: KindCharsRecord | None = Field(None, alias="charsBefore")
    chars_after: KindCharsRecord | None = Field(None, alias="charsAfter")


class AfterRecord(LedgerLine):
    event: Literal["after"]
    compaction_at: str = Field(alias="compactionAt")
    read: int
    write: int
    seconds: int
    is_cold: bool = Field(alias="isCold")


class RecallRecord(LedgerLine):
    event: Literal["recall"]
    returned_chars: int = Field(alias="returnedChars")
    compaction_at: str | None = Field(None, alias="compactionAt")


LEDGER_LINE = TypeAdapter(
    Annotated[
        CompactionRecord | AfterRecord | RecallRecord, Field(discriminator="event")
    ]
)


class CacheCreationRecord(ExternalRecord):
    ephemeral_5m_input_tokens: int | None = None
    ephemeral_1h_input_tokens: int | None = None


class UsageRecord(ExternalRecord):
    cache_read_input_tokens: int | None = None
    cache_creation_input_tokens: int | None = None
    cache_creation: CacheCreationRecord | None = None


class BlockRecord(ExternalRecord):
    type: str
    id: str | None = None
    name: str | None = None
    input: dict[str, Any] | None = None
    text: str | None = None


class MessageRecord(ExternalRecord):
    id: str | None = None
    model: str | None = None
    usage: UsageRecord | None = None
    content: list[BlockRecord] | str | None = None


class CompactMetadataRecord(ExternalRecord):
    trigger: str


class TranscriptRow(ExternalRecord):
    type: str | None = None
    subtype: str | None = None
    timestamp: str | None = None
    uuid: str | None = None
    is_sidechain: bool | None = Field(None, alias="isSidechain")
    is_compact_summary: bool | None = Field(None, alias="isCompactSummary")
    is_api_error: bool | None = Field(None, alias="isApiErrorMessage")
    message: MessageRecord | None = None
    compact_metadata: CompactMetadataRecord | None = Field(
        None, alias="compactMetadata"
    )
