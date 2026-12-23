import argparse
from datetime import datetime, timedelta
from pathlib import Path

from ctx_report.renderer import ReportRenderer
from ctx_report.report import ReportBuilder


class ReportCommand:
    """`python -m ctx_report [--days N] DATA_FOLDER ACCOUNT_FOLDER...`"""

    DEFAULT_DAYS = 7
    # The mod keeps its ledger this long.
    MAX_DAYS = 180

    def __init__(self, now: datetime) -> None:
        self.now = now

    def build_text(self, arguments: list[str]) -> str:
        parser = self._build_parser()
        options = parser.parse_args(arguments)
        if not 1 <= options.days <= ReportCommand.MAX_DAYS:
            parser.error(f"--days takes 1 to {ReportCommand.MAX_DAYS}")
        if not (options.data_folder / "ledger").is_dir():
            parser.error(f"no ledger folder in {options.data_folder}")
        if not any(
            (folder / "projects").is_dir() for folder in options.account_folders
        ):
            parser.error("no account folder holds a projects folder")
        builder = ReportBuilder(
            data_folder=options.data_folder, account_folders=options.account_folders
        )
        # Local calendar days ending today, as /ctx-stats counts them.
        first_day = self.now.date() - timedelta(days=options.days - 1)
        start = datetime.combine(first_day, datetime.min.time()).astimezone()

        return ReportRenderer().render(builder.build(start=start, end=self.now))

    @classmethod
    def _build_parser(cls) -> argparse.ArgumentParser:
        parser = argparse.ArgumentParser(
            prog="python -m ctx_report",
            description="Prints a Markdown report on the context mod's compactions. Reads only.",
        )
        parser.add_argument("--days", type=int, default=cls.DEFAULT_DAYS)
        parser.add_argument(
            "data_folder", type=Path, help="the plugin data folder, with ledger/"
        )
        parser.add_argument(
            "account_folders",
            type=Path,
            nargs="+",
            help="account config folders, with projects/",
        )

        return parser
