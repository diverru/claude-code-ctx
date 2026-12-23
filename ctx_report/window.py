from ctx_report.codes import Boundary, Transcript, Window


class WindowAnalyzer:
    """What happened in a transcript from one compaction up to the next."""

    # The tool calls after a compaction in which lost context would show as repeated work.
    CALLS_AFTER = 40

    @classmethod
    def build_window(cls, transcript: Transcript, boundary: Boundary) -> Window:
        following = transcript.boundaries[transcript.boundaries.index(boundary) + 1 :]
        end = following[0] if following else None
        request_end = end.request_index if end else None
        requests = transcript.requests[boundary.request_index : request_end]
        previous = None
        if boundary.request_index:
            previous = transcript.requests[boundary.request_index - 1]
        call_end = end.call_index if end else None
        calls = transcript.calls[boundary.call_index : call_end][: cls.CALLS_AFTER]
        seen: set[tuple[str, str]] = set()
        for call in transcript.calls[: boundary.call_index]:
            if call.key is not None:
                seen.add((call.name, call.key))
        counts = {"Read": [0, 0], "Bash": [0, 0]}
        for call in calls:
            if call.name not in counts or call.key is None:
                continue
            counts[call.name][0] += 1
            counts[call.name][1] += (call.name, call.key) in seen
            seen.add((call.name, call.key))
        errors_end = end.error_index if end else transcript.error_count
        size_before = None
        idle_seconds = None
        if previous is not None:
            size_before = previous.read + previous.write
            idle_seconds = round((boundary.time - previous.time).total_seconds())

        return Window(
            previous=previous,
            requests=requests,
            is_closed=end is not None,
            size_before=size_before,
            idle_seconds=idle_seconds,
            files_read=counts["Read"][0],
            files_read_again=counts["Read"][1],
            commands=counts["Bash"][0],
            commands_again=counts["Bash"][1],
            api_errors=errors_end - boundary.error_index,
        )
