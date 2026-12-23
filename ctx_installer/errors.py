class InstallerError(Exception):
    """The installer stops; the message tells why."""


class UsageError(InstallerError):
    """The command line is wrong."""


class UnreadableFileError(InstallerError):
    """A file cannot be read."""


class CommandError(InstallerError):
    """An external command failed."""


class InterruptedRunError(InstallerError):
    """A managed or unmanaged run stopped after its first change."""

    def __init__(self, *, reason: BaseException, state: str, notes: list[str]):
        super().__init__(str(reason))
        self.reason = reason
        self.state = state
        self.notes = notes
