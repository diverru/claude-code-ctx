import fcntl
import os
from pathlib import Path
from types import TracebackType

from ctx_installer.errors import InstallerError


class RunLock:
    """One installer run at a time: two would spoil each other's copy of the data.

    The kernel drops the lock with the process, so a dead run leaves nothing to clear.
    """

    def __init__(self, path: Path) -> None:
        self.path = path
        self.descriptor: int | None = None

    def __enter__(self) -> "RunLock":
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        descriptor = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            os.close(descriptor)
            raise InstallerError(
                "Another run of the installer is in progress; wait until it ends."
            ) from error
        self.descriptor = descriptor
        return self

    def __exit__(
        self,
        exception_type: type[BaseException] | None,
        exception: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        os.close(self.descriptor)
