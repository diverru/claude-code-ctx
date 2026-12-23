import sys

from ctx_installer.errors import InstallerError


class Terminal:
    """Asks the user on the terminal; tests replace it with a fake."""

    @staticmethod
    def ask_confirmation(question: str) -> bool:
        if not sys.stdin.isatty():
            raise InstallerError("The confirmation needs a terminal; nothing changed.")
        try:
            answer = input(f"{question} [y/N] ")
        except (EOFError, KeyboardInterrupt):
            return False
        return answer.strip().lower() in ("y", "yes")
