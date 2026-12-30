from statistics import median

from ctx_report.codes import (
    ClaudeCompaction,
    CoreCompaction,
    ModCompaction,
    Report,
    Window,
)


class ReportRenderer:
    """Markdown for an agent: numbers, session ids and transcript paths, no text."""

    UNKNOWN = "n/a"
    FIELD_ORDERS = (
        "`fork` is input/cacheRead/cacheWrite/output; `charsBefore` and `charsAfter` are "
        "steps/toolOutputs/toolInputs/userText/reports/notes/state."
    )
    # An idle compaction runs about this long after the last request.
    IDLE_MINUTES = (50, 65)
    # The fields of a ledger line a heading or a list already shows.
    SHOWN_APART = {"event", "session_id", "transcript_path"}
    NOT_COMPUTABLE = [
        "Whether the condensed history kept the work on track: only repeated reads and commands and API errors hint at it.",
        "What Claude's own compaction would have written over the same history: its numbers here are medians.",
        "The tokens of Claude's summary call: transcripts do not record it, so its input and output stay assumed.",
        "What the history shrank by in a rewind after a compaction.",
    ]

    @classmethod
    def render(cls, report: Report) -> str:
        sections = [
            cls._render_head(report),
            cls._render_measured(report),
            cls._render_mod(report),
            cls._render_details(report),
            cls._render_unchanged(report),
            cls._render_core(report),
            cls._render_limits(),
        ]
        blocks = []
        for section in sections:
            if section:
                blocks.append("\n".join(section))

        return "\n\n".join(blocks) + "\n"

    @classmethod
    def _render_limits(cls) -> list[str]:
        lines = ["## Not computable", ""]
        for limit in cls.NOT_COMPUTABLE:
            lines.append(f"- {limit}")

        return lines

    @classmethod
    def _render_head(cls, report: Report) -> list[str]:
        lines = [
            f"# ctx report, {report.start:%Y-%m-%d} to {report.end:%Y-%m-%d}",
            "",
            f"- Transcripts read: {report.transcript_count}.",
            f"- Ledger lines and transcript rows that could not be read: {report.unreadable_lines} and {report.unreadable_rows}.",
            "- Costs are dollars at API prices for the requests after each compaction up to the next one: with the mod as paid, "
            "with Claude's own compaction and with none as the mod's hooks/cost.ts defines them.",
            "- Read again / run again: of the Read and Bash calls among the first 40 tool calls after a compaction, those on a "
            "file or command already seen earlier in the transcript.",
            f"- Recalls that name no compaction (lines of an earlier version, or an id the mod did not know): "
            f"{report.unnamed_recalls}, {report.unnamed_recall_chars} characters. They are in no compaction's count.",
        ]
        if report.bare_folders:
            folders = ", ".join(map(str, report.bare_folders))
            lines.append(f"- No transcripts reachable in: {folders}.")

        return lines

    @classmethod
    def _render_measured(cls, report: Report) -> list[str]:
        low, high = cls.IDLE_MINUTES
        automatic_count = 0
        idle_count = 0
        full_count = 0
        # One no request came after says nothing about sizes.
        used: list[CoreCompaction] = []
        for compaction in report.core:
            if compaction.boundary.trigger != "auto":
                continue
            automatic_count += 1
            seconds = compaction.window.idle_seconds
            if seconds is None:
                continue
            if seconds < low * 60:
                full_count += 1
            elif seconds <= high * 60:
                idle_count += 1
                if compaction.window.requests:
                    used.append(compaction)
        head = [
            "## Claude's own compaction, measured",
            "",
            f"- {len(report.core)} compactions with a summary, {automatic_count} of them automatic: {idle_count} idle "
            f"({low}-{high} minutes after the last request), {full_count} from a full window, "
            f"{automatic_count - idle_count - full_count} after a longer pause or with no request before.",
        ]
        if not used:
            return head + [
                "- No idle one with a request after it: the constants cannot be checked."
            ]

        return head + cls._render_medians(used)

    @classmethod
    def _render_medians(cls, used: list[CoreCompaction]) -> list[str]:
        back_count = 0
        sizes_before: list[int] = []
        first_sizes: list[int] = []
        first_reads: list[int] = []
        first_writes: list[int] = []
        tenth_sizes: list[int] = []
        summary_chars: list[int] = []
        request_counts: list[int] = []
        for compaction in used:
            window = compaction.window
            first = window.requests[0]
            back_count += (first.time - window.previous.time).total_seconds() <= 3600
            sizes_before.append(window.size_before)
            first_sizes.append(first.read + first.write)
            first_reads.append(first.read)
            first_writes.append(first.write)
            summary_chars.append(compaction.boundary.summary_chars)
            if len(window.requests) > 9:
                tenth = window.requests[9]
                tenth_sizes.append(tenth.read + tenth.write)
            if window.is_closed:
                request_counts.append(len(window.requests))
        measures = [
            ("size before", "-", sizes_before),
            ("first request, size", ClaudeCompaction.HISTORY, first_sizes),
            ("first request, read", ClaudeCompaction.FIRST_READ, first_reads),
            ("first request, written", ClaudeCompaction.FIRST_WRITE, first_writes),
            ("size after 10 requests", "-", tenth_sizes),
            ("summary characters", "-", summary_chars),
            ("requests until the next one", "-", request_counts),
        ]
        rows = []
        for name, assumed, values in measures:
            measured = round(median(values)) if values else cls.UNKNOWN
            rows.append([name, assumed, measured])

        return [
            f"- Back within an hour of the last request: {back_count} of {len(used)} idle ones with a request after them.",
            "",
        ] + cls._build_table(["idle ones, median", "assumed", "measured"], rows)

    @classmethod
    def _render_mod(cls, report: Report) -> list[str]:
        head = ["## Compactions by the mod", ""]
        if not report.mod:
            return head + ["None stood in the period."]

        rows = []
        priced_count = 0
        mod_total = claude_total = none_total = 0.0
        for compaction in report.mod:
            rows.append(cls._build_mod_row(compaction))
            costs = compaction.costs
            if costs is None:
                continue
            priced_count += 1
            mod_total += costs.mod
            claude_total += costs.claude
            none_total += costs.none
        columns = [
            "session",
            "time",
            "trigger",
            "before",
            "first after",
            "requests",
            "$ mod",
            "$ claude",
            "$ none",
            "recalls",
            "read again",
            "run again",
            "API errors",
        ]
        total = (
            f"Total of {priced_count} priced: with the mod ${mod_total:.2f}, Claude's own "
            f"${claude_total:.2f}, none ${none_total:.2f}."
        )

        return head + cls._build_table(columns, rows) + ["", total]

    @classmethod
    def _build_mod_row(cls, compaction: ModCompaction) -> list[object]:
        record = compaction.record
        window = compaction.window
        size_before = record.size_before
        first_size = None
        request_count = None
        if window is not None:
            size_before = size_before or window.size_before
            request_count = len(window.requests)
            if window.requests:
                first_size = window.requests[0].read + window.requests[0].write
        money: list[str | None] = [None, None, None]
        costs = compaction.costs
        if costs is not None:
            money = [f"{costs.mod:.2f}", f"{costs.claude:.2f}", f"{costs.none:.2f}"]

        return [
            compaction.session_id[:8],
            record.timestamp[:16],
            record.trigger,
            size_before,
            first_size,
            request_count,
            *money,
            compaction.recall_count,
            *cls._build_rework_cells(window),
        ]

    @classmethod
    def _build_rework_cells(cls, window: Window | None) -> list[str | None]:
        if window is None:
            return [None, None, None]

        return [
            f"{window.files_read_again}/{window.files_read}",
            f"{window.commands_again}/{window.commands}",
            str(window.api_errors),
        ]

    @classmethod
    def _render_details(cls, report: Report) -> list[str]:
        if not report.mod:
            return []
        lines = ["## Each compaction of the mod"]
        for compaction in report.mod:
            lines += ["", *cls._render_compaction(compaction)]

        return lines

    @classmethod
    def _render_compaction(cls, compaction: ModCompaction) -> list[str]:
        record = compaction.record
        path = compaction.transcript_path or record.transcript_path or cls.UNKNOWN
        lines = [
            f"### {compaction.session_id} {record.timestamp}",
            "",
            f"- transcript: {path}",
        ]
        fields = record.model_dump(
            by_alias=True, exclude={*cls.SHOWN_APART, "timestamp"}
        )
        for name, value in fields.items():
            lines.append(f"- {name}: {cls._format_value(value)}")
        window = compaction.window
        if window is not None:
            lines.append(
                f"- in the transcript: sizeBefore {window.size_before}, idleSeconds {window.idle_seconds}"
            )
        if window is not None and window.requests and window.size_before:
            removed = window.size_before
            removed -= window.requests[0].read + window.requests[0].write
            lines.append(
                f"- tokens removed: {removed} by the sizes, {record.saved_chars // 4} by characters / 4"
            )
        first = compaction.first_request
        if first is not None:
            temperature = "cold" if first.is_cold else "warm"
            lines.append(
                f"- first request: read {first.read}, write {first.write}, after {first.seconds} s, {temperature}"
            )
        lines.append(
            f"- recalled afterwards: {compaction.recall_count} times, {compaction.recall_chars} characters"
        )
        if compaction.unnamed_recalls:
            lines.append(
                f"- later recalls of this session that name no compaction: {compaction.unnamed_recalls}"
            )
        if compaction.is_folded:
            lines.append(
                "- no request before the next compaction: its costs are counted with that one"
            )
        if compaction.gap:
            lines.append(f"- not computed: {compaction.gap}")

        return lines

    @classmethod
    def _format_value(cls, value: object) -> str:
        if value is None:
            return cls.UNKNOWN
        if not isinstance(value, dict):
            return str(value)
        parts = []
        for name, amount in value.items():
            parts.append(f"{name} {amount}")

        return ", ".join(parts)

    @classmethod
    def _render_unchanged(cls, report: Report) -> list[str]:
        if not report.unchanged:
            return []
        columns = ["session"]
        rows = []
        paths: set[str] = set()
        for compaction in report.unchanged:
            fields = compaction.record.model_dump(
                by_alias=True, exclude=cls.SHOWN_APART
            )
            columns = ["session", *fields]
            cells = map(cls._format_cell, fields.values())
            rows.append([compaction.session_id[:8], *cells])
            if compaction.record.transcript_path:
                paths.add(compaction.record.transcript_path)
        lines = ["## Compactions of the mod that did not stand", ""]
        lines += [cls.FIELD_ORDERS, ""]
        lines += cls._build_table(columns, rows)

        return lines + ["", "Transcripts:", ""] + cls._build_list(sorted(paths))

    @classmethod
    def _format_cell(cls, value: object) -> object:
        if isinstance(value, dict):
            return "/".join(map(str, value.values()))

        return value

    @classmethod
    def _render_core(cls, report: Report) -> list[str]:
        if not report.core:
            return []
        rows = []
        paths: set[str] = set()
        for compaction in report.core:
            rows.append(cls._build_core_row(compaction))
            paths.add(str(compaction.transcript_path))
        columns = [
            "session",
            "time",
            "trigger",
            "before",
            "idle min",
            "first after",
            "requests",
            "read again",
            "run again",
            "API errors",
        ]
        lines = ["## Compactions by Claude Code itself", ""]
        lines += cls._build_table(columns, rows)
        lines += ["", "Transcripts (the file name is the session id):", ""]

        return lines + cls._build_list(sorted(paths))

    @classmethod
    def _build_core_row(cls, compaction: CoreCompaction) -> list[object]:
        window = compaction.window
        idle_minutes = None
        if window.idle_seconds is not None:
            idle_minutes = round(window.idle_seconds / 60)
        first_size = None
        if window.requests:
            first_size = window.requests[0].read + window.requests[0].write

        return [
            compaction.session_id[:8],
            f"{compaction.boundary.time:%Y-%m-%dT%H:%M}",
            compaction.boundary.trigger,
            window.size_before,
            idle_minutes,
            first_size,
            len(window.requests),
            *cls._build_rework_cells(window),
        ]

    @classmethod
    def _build_list(cls, items: list[str]) -> list[str]:
        return [f"- {item}" for item in items]

    @classmethod
    def _build_table(cls, columns: list[str], rows: list[list[object]]) -> list[str]:
        lines = [cls._build_row(columns), cls._build_row(["---"] * len(columns))]
        for row in rows:
            lines.append(cls._build_row(row))

        return lines

    @classmethod
    def _build_row(cls, cells: list[object]) -> str:
        texts = []
        for cell in cells:
            texts.append(cls.UNKNOWN if cell is None else str(cell))

        return "| " + " | ".join(texts) + " |"
