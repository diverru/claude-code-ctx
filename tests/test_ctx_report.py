import contextlib
import io
import os
import re
import tempfile
import unittest
from pathlib import Path

from ctx_report.codes import ClaudeCompaction, CostComparison, Price
from ctx_report.cost_model import CostModel
from ctx_report.records import ForkRecord
from ctx_report.transcript import TranscriptReader
from tests.ctx_report_world import ReportWorld


class ContextReportTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.world = ReportWorld(Path(temporary.name))

    def _write_idle_session(self) -> None:
        """An idle compaction 54 minutes after the last request, the next one at 62."""
        world = self.world
        read = {"file_path": "/secret/file"}
        rows = [
            world.build_reply(0, read=0, write=433_000, calls=[("Read", read)]),
            world.build_boundary(54),
            # The summary of an earlier compaction, copied with the time it had.
            world.build_summary(-60, 500),
            world.build_reply(
                62,
                read=21_000,
                write=133_000,
                calls=[("Read", read), ("Bash", {"command": "SECRET-COMMAND"})],
            ),
            {
                "type": "assistant",
                "timestamp": world.get_time(63),
                "uuid": "error",
                "isApiErrorMessage": True,
                "message": {"model": "<synthetic>", "content": "SECRET-ERROR"},
            },
        ]
        path = world.write_transcript("idle-session", rows)
        compaction = world.build_compaction(53.999, path)
        recall = {
            "event": "recall",
            "timestamp": world.get_time(63),
            "sessionId": "idle-session",
            "returnedChars": 700,
            "compactionAt": compaction["timestamp"],
        }
        world.write_ledger("idle-session", [compaction, recall])

    def test_compaction_of_the_mod_gets_costs_rework_errors_and_recalls(self):
        self._write_idle_session()

        text = self.world.run()

        # Time, trigger, before, first after, requests, three costs, recalls, rework.
        self.assertRegex(
            text,
            r"\| idle-ses \| [^|]+ \| auto \| 433000 \| 154000 \| 1 \| 1\.23 \| 0\.75 "
            r"\| 3\.30 \| 1 \| 1/1 \| 0/1 \| 1 \|",
        )
        self.assertIn("Total of 1 priced: with the mod $1.23", text)
        self.assertIn("- recalled afterwards: 1 times, 700 characters", text)
        self.assertIn(
            "- tokens removed: 279000 by the sizes, 141000 by characters / 4", text
        )
        self.assertIn("idle-session.jsonl", text)

    def test_report_holds_no_conversation_text_and_writes_nothing(self):
        self._write_idle_session()
        before = self.world.list_files()

        text = self.world.run()

        for secret in ("SECRET", "/secret/file"):
            self.assertNotIn(secret, text)
        self.assertEqual(self.world.list_files(), before)

    def test_claude_compactions_are_measured_again(self):
        world = self.world
        rows = [
            world.build_reply(0, read=0, write=250_000),
            world.build_boundary(55),
            world.build_summary(55, 14_000),
            world.build_reply(120, read=24_000, write=72_000),
        ]
        world.write_transcript("core-session", rows)

        text = world.run()

        self.assertIn("1 compactions with a summary, 1 of them automatic: 1 idle", text)
        self.assertIn("Back within an hour of the last request: 0 of 1", text)
        self.assertIn("| first request, size | 95000 | 96000 |", text)
        self.assertIn("| summary characters | - | 14000 |", text)
        self.assertIn("None stood in the period.", text)
        self.assertRegex(text, r"\| core-ses \| [^|]+ \| auto \| 250000 \| 55 \| 96000")

    def test_compactions_with_no_request_between_them_are_costed_together(self):
        world = self.world
        rows = [
            world.build_reply(0, read=0, write=433_000),
            world.build_boundary(10),
            world.build_boundary(20),
            world.build_reply(30, read=21_000, write=133_000),
        ]
        path = world.write_transcript("twice", rows)
        lines = [world.build_compaction(minutes, path) for minutes in (10, 20)]
        world.write_ledger("twice", lines)

        text = world.run()

        self.assertIn("Total of 1 priced", text)
        self.assertIn("its costs are counted with that one", text)

    def _get_scenario_costs(self, later: dict) -> tuple[CostComparison, str]:
        """200000 before, a first request after the compaction, then `later`."""
        world = self.world
        rows = [
            world.build_reply(0, read=180_000, write=20_000),
            world.build_boundary(1),
            world.build_reply(2, read=20_000, write=82_000),
            world.build_reply(**later),
        ]
        path = world.write_transcript("scenario", rows)
        fork = {
            "input": 1000,
            "cacheRead": 200_000,
            "cacheWrite": 2000,
            "output": 3000,
        }
        world.write_ledger("scenario", [world.build_compaction(1, path, fork=fork)])
        transcript = TranscriptReader(path).read()
        costs = CostModel.get_costs(
            previous=transcript.requests[0],
            requests=transcript.requests[1:],
            forks=[ForkRecord.model_validate(fork)],
            saved_chars=564_000,
            idle_seconds=60,
            first_request=None,
        )

        return costs, world.run()

    def test_cold_request_is_charged_as_written_only_for_what_it_did_not_read(self):
        # The requests of the same test in hooks/register.test.ts, two hours apart here.
        later = {"minutes": 122, "read": 25_000, "write": 85_000}

        costs, text = self._get_scenario_costs(later)

        self.assertEqual(costs, CostComparison(mod=1.401, claude=1.272, none=1.445))
        self.assertIn(f"Claude's own ${1.272:.2f}, none ${1.445:.2f}", text)

    def test_later_request_that_lost_the_cache_is_cold_in_all_three_costs(self):
        # The requests of the same test in hooks/register.test.ts.
        later = {"minutes": 3, "read": 0, "write": 110_000}

        costs, text = self._get_scenario_costs(later)

        self.assertEqual(costs, CostComparison(mod=1.596, claude=1.467, none=1.64))
        self.assertIn("with the mod $1.60, Claude's own $1.47, none $1.64", text)

    def test_first_request_without_a_price_leaves_the_compaction_unpriced(self):
        world = self.world
        rows = [
            world.build_reply(0, read=0, write=433_000),
            world.build_boundary(1),
            world.build_reply(2, read=0, write=154_000, model="claude-haiku-5-5"),
        ]
        path = world.write_transcript("haiku", rows)
        world.write_ledger("haiku", [world.build_compaction(1, path)])

        text = world.run()

        self.assertIn("Total of 0 priced", text)
        self.assertIn("not computed: no price for the model", text)

    def test_open_window_does_not_count_as_requests_until_the_next_compaction(self):
        world = self.world
        rows = [
            world.build_reply(0, read=0, write=250_000),
            world.build_boundary(55),
            world.build_summary(55, 14_000),
            world.build_reply(120, read=24_000, write=72_000),
        ]
        world.write_transcript("open-session", rows)

        text = world.run()

        self.assertIn("| requests until the next one | - | n/a |", text)

    def test_recall_that_names_no_compaction_is_counted_apart(self):
        world = self.world
        path = world.write_transcript(
            "old",
            [
                world.build_reply(0, read=0, write=433_000),
                world.build_boundary(1),
                world.build_reply(2, read=21_000, write=133_000),
            ],
        )
        recall = {
            "event": "recall",
            "timestamp": world.get_time(3),
            "sessionId": "old",
            "returnedChars": 700,
        }
        # One from before the compaction cannot be of it.
        earlier = recall | {"timestamp": world.get_time(0.5)}
        world.write_ledger("old", [earlier, world.build_compaction(1, path), recall])

        text = world.run()

        self.assertIn("an id the mod did not know): 2, 1400 characters", text)
        self.assertIn("- recalled afterwards: 0 times, 0 characters", text)
        self.assertIn(
            "- later recalls of this session that name no compaction: 1", text
        )

    def test_compaction_that_did_not_stand_keeps_its_journal_fields(self):
        world = self.world
        path = world.write_transcript("kept", [world.build_reply(0, read=0, write=5)])
        line = world.build_compaction(
            1,
            path,
            outcome="no-candidates",
            fork=None,
            savedChars=0,
            sizeBefore=123_456,
            charsBefore={
                "steps": 1,
                "toolOutputs": 2,
                "toolInputs": 3,
                "userText": 4,
                "notes": 5,
                "state": 6,
            },
        )
        world.write_ledger("kept", [line])

        text = world.run()

        self.assertIn("## Compactions of the mod that did not stand", text)
        self.assertRegex(text, r"\| kept \|.*\| no-candidates \| False \|")
        self.assertIn("| 123456 |", text)
        # A line without the fields of a report holds none.
        self.assertIn("| cutReports |", text.replace("cutSteps | ", ""))
        self.assertIn("| 1/2/3/4/0/5/6 |", text)

    def test_reports_cut_and_their_characters_are_shown(self):
        world = self.world
        path = world.write_transcript("told", [world.build_reply(0, read=0, write=5)])
        chars = {
            "steps": 1,
            "toolOutputs": 2,
            "toolInputs": 3,
            "userText": 4,
            "reports": 7,
            "notes": 5,
            "state": 6,
        }
        line = world.build_compaction(
            1, path, cutSteps=3, cutReports=2, charsBefore=chars
        )
        world.write_ledger("told", [line])

        text = world.run()

        self.assertIn("- cutSteps: 3", text)
        self.assertIn("- cutReports: 2", text)
        self.assertIn("userText 4, reports 7, notes 5", text)

    def test_cache_expiry_is_judged_at_the_start_of_the_fork(self):
        world = self.world
        rows = [
            world.build_reply(0, read=0, write=433_000),
            # 60.2 minutes after the request, by a fork of 30 seconds.
            world.build_boundary(60.2),
            world.build_reply(61, read=21_000, write=133_000),
        ]
        path = world.write_transcript("edge", rows)
        fork = {"input": 0, "cacheRead": 0, "cacheWrite": 433_000, "output": 0}
        line = world.build_compaction(60.2, path, fork=fork, forkMilliseconds=30_000)
        world.write_ledger("edge", [line])

        text = world.run()

        # The summary call reads 433000 at 0.20: written they would cost 3.46.
        self.assertIn("Claude's own $0.75", text)

    def _run_idle_case(self, first: dict, *, after: bool | None = None) -> str:
        """433000 cached, a compaction, then `first`: the cases of idleCompaction in
        hooks/register.test.ts. `after`: what the mod recorded as its coldness."""
        world = self.world
        minutes = first["minutes"]
        boundary = 54 if minutes > 60 else 1
        rows = [
            world.build_reply(0, read=0, write=433_000),
            world.build_boundary(boundary),
            world.build_reply(**first),
        ]
        path = world.write_transcript("case", rows)
        compaction = world.build_compaction(boundary, path)
        lines = [compaction]
        if after is not None:
            lines.append(
                {
                    "event": "after",
                    "timestamp": world.get_time(minutes),
                    "sessionId": "case",
                    "compactionAt": compaction["timestamp"],
                    "read": first["read"],
                    "write": first["write"],
                    "seconds": 60,
                    "isCold": after,
                }
            )
        world.write_ledger("case", lines)

        return world.run()

    def test_read_that_only_the_fork_kept_warm_is_not_read_without_it(self):
        text = self._run_idle_case({"minutes": 62, "read": 290_000, "write": 1000})

        # mod 0.2286, Claude's own 0.7536, none 3.269.
        self.assertIn("with the mod $0.23, Claude's own $0.75, none $3.27", text)

    def test_model_switch_that_drops_no_cache_is_warm_in_all_three_costs(self):
        first = {"minutes": 2, "read": 21_000, "write": 22_000}
        first["model"] = "claude-sonnet-5-5"
        for after in (None, False):
            with self.subTest(after=after):
                text = self._run_idle_case(first, after=after)

                # mod 0.2527, Claude's own 0.4711, none 0.0433.
                self.assertIn(
                    "with the mod $0.25, Claude's own $0.47, none $0.04", text
                )

    def test_recorded_first_request_goes_before_the_report_s_own_judgement(self):
        first = {"minutes": 2, "read": 21_000, "write": 22_000}
        first["model"] = "claude-sonnet-5-5"

        text = self._run_idle_case(first, after=True)

        # None writes all but the 21000 read: 1.6501.
        self.assertIn("none $1.65", text)

    def test_claude_compaction_between_two_of_the_mod_keeps_their_costs_apart(self):
        world = self.world
        rows = [
            world.build_reply(0, read=0, write=433_000),
            world.build_boundary(10),
            world.build_boundary(12),
            world.build_summary(12, 14_000),
            world.build_boundary(20),
            world.build_reply(30, read=21_000, write=133_000),
        ]
        path = world.write_transcript("apart", rows)
        lines = [world.build_compaction(minutes, path) for minutes in (10, 20)]
        world.write_ledger("apart", lines)

        text = world.run()

        self.assertIn("Total of 2 priced", text)
        self.assertNotIn("its costs are counted with that one", text)

    def test_two_compactions_folded_into_one_are_late_as_the_first_was(self):
        # The two cases of twoCompactions in hooks/register.test.ts, in dollars:
        # mod 0.0642, Claude's own 2.3382 when late and 0.162 when not, none 0.
        for minutes, claude in (((65, 66), "2.34"), ((59.9, 60.5), "0.16")):
            with self.subTest(minutes=minutes):
                world = self.world
                boundaries = [world.build_boundary(minute) for minute in minutes]
                reply = world.build_reply(0, read=0, write=300_000)
                path = world.write_transcript("fold", [reply, *boundaries])
                lines = []
                for minute, read in zip(minutes, (21_000, 300_000), strict=True):
                    fork = {"input": 0, "cacheRead": read, "cacheWrite": 0, "output": 0}
                    lines.append(world.build_compaction(minute, path, fork=fork))
                world.write_ledger("fold", lines)

                text = world.run()

                self.assertIn(
                    f"with the mod $0.06, Claude's own ${claude}, none $0.00", text
                )

    def test_session_with_nothing_in_the_period_opens_no_transcript(self):
        world = self.world
        path = world.write_transcript(
            "long-ago", [world.build_reply(0, read=0, write=5)]
        )
        os.utime(path, (0, 0))
        line = world.build_compaction(1, path, timestamp="2020-01-01T00:00:00+00:00")
        world.write_ledger("long-ago", [line])

        text = world.run()

        self.assertIn("Transcripts read: 0.", text)

    def test_line_of_an_unknown_shape_and_a_missing_transcript_are_named(self):
        world = self.world
        gone = world.projects / "gone.jsonl"
        compaction = world.build_compaction(1, gone)
        world.write_ledger("gone", [compaction, {"event": "compaction"}])

        text = world.run()

        self.assertIn("could not be read: 1 and 0", text)
        self.assertIn("not computed: no transcript or compaction boundary found", text)
        self.assertIn("## Not computable", text)

    def test_bad_arguments_stop_with_usage(self):
        for arguments in (["--days", "0"], ["--days", "181"]):
            with self.subTest(arguments=arguments):
                with contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit):
                        self.world.run(*arguments)

    def _build_price(self, numbers: list[str]) -> Price:
        read = dict(zip(Price.__dataclass_fields__, map(int, numbers), strict=True))

        return Price(**read)

    def test_prices_and_measured_sizes_are_those_of_the_mod(self):
        source = (Path(__file__).resolve().parents[1] / "ctx/hooks/cost.ts").read_text()
        named = {
            name: self._build_price(numbers)
            for name, *numbers in re.findall(
                r"const (\w+): Price = \{ input: (\d+), cacheRead: (\d+), write5m: (\d+), "
                r"write1h: (\d+), output: (\d+) \}",
                source,
            )
        }
        table = source[source.index("const PRICES") :]
        table = table[: table.index("\n}")]
        prices = {
            name: named[alias]
            for name, alias in re.findall(r"'([\w-]+)': ([A-Z]\w*)", table)
        }
        for name, *numbers in re.findall(
            r"'([\w-]+)': \{ input: (\d+), cacheRead: (\d+), write5m: (\d+), "
            r"write1h: (\d+), output: (\d+) \}",
            table,
        ):
            prices[name] = self._build_price(numbers)

        self.assertEqual(prices, CostModel.PRICES)
        self.assertIn("CLAUDE_SUMMARY = { input: 3000, output: 4500 }", source)
        self.assertEqual(
            (ClaudeCompaction.SUMMARY_INPUT, ClaudeCompaction.SUMMARY_OUTPUT),
            (3000, 4500),
        )
        self.assertIn("CLAUDE_FIRST = { read: 25_000, write: 70_000 }", source)
        self.assertEqual(
            (ClaudeCompaction.FIRST_READ, ClaudeCompaction.FIRST_WRITE),
            (25_000, 70_000),
        )
