import sys
from datetime import datetime

from ctx_report.command import ReportCommand


def main() -> None:
    command = ReportCommand(now=datetime.now().astimezone())
    sys.stdout.write(command.build_text(sys.argv[1:]))


if __name__ == "__main__":
    main()
