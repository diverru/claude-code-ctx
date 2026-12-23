import os
import shutil
import stat
import tempfile
from pathlib import Path

from ctx_installer.errors import InstallerError, InterruptedRunError
from ctx_installer.path_walker import PathWalker
from ctx_installer.records import InstallLayout


class DataGuard:
    """A private copy of the plugin data folder, so a CLI call cannot lose it.

    The folder name of a copy tells how far it got: a pending one outlives the process
    and the next run restores from it before anything else.
    """

    PENDING_PREFIX = "ctx-data.pending."

    def __init__(self, layout: InstallLayout) -> None:
        self.layout = layout
        self.copy_directory: Path | None = None

    @property
    def is_pending(self) -> bool:
        directory = self.copy_directory
        return directory is not None and directory.name.startswith(
            DataGuard.PENDING_PREFIX
        )

    def validate_source(self) -> None:
        data_directory = self.layout.data_directory
        if not PathWalker.is_present(data_directory):
            return
        if data_directory.is_symlink() or not data_directory.is_dir():
            raise InstallerError(f"Plugin data is not a folder: {data_directory}.")
        for current, directories, files in os.walk(
            data_directory, onerror=PathWalker.stop_walk
        ):
            for name in [*directories, *files]:
                self._validate_entry(Path(current) / name)

    @classmethod
    def _validate_entry(cls, path: Path) -> None:
        mode = os.lstat(path).st_mode
        if stat.S_ISDIR(mode):
            return
        if not stat.S_ISREG(mode):
            raise InstallerError(f"Plugin data holds a link or a device: {path}.")
        if not os.access(path, os.R_OK):
            raise InstallerError(f"Plugin data holds an unreadable file: {path}.")

    def take(self) -> None:
        if not self.layout.data_directory.is_dir():
            return
        self.layout.data_copy_directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory = Path(
            tempfile.mkdtemp(
                prefix="ctx-data.taking.", dir=self.layout.data_copy_directory
            )
        )
        try:
            # A folder inside keeps the private mode: copytree copies the source's mode.
            shutil.copytree(self.layout.data_directory, directory / "data")
        except BaseException:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        self.copy_directory = self._rename(directory, DataGuard.PENDING_PREFIX)

    def restore_pending(self) -> None:
        """Finishes the restore an earlier run could not."""
        pending = self._list_pending()
        if not pending:
            return
        if len(pending) > 1:
            names = ", ".join(str(path) for path in pending)
            raise InstallerError(
                f"More than one copy of plugin data awaits a restore: {names}. Keep "
                "the right one and move the others elsewhere."
            )
        self.copy_directory = pending[0]
        print(f"An earlier run left a restore pending: restoring from {pending[0]}.")
        try:
            self.validate_source()
            self.restore_and_verify()
        except KeyboardInterrupt as error:
            raise InterruptedRunError(
                reason=error,
                state="a restore of plugin data is still pending, nothing else changed",
                notes=[f"The copy to restore from is {pending[0]}."],
            ) from error
        except (InstallerError, OSError) as error:
            raise InstallerError(
                f"Plugin data could not be restored from {pending[0]}: {error}"
            ) from error
        print(f"Plugin data is restored; the copy stays in {self.copy_directory}.")

    def restore_and_verify(self) -> None:
        for saved, target in self._list_lost():
            self._restore_file(saved, target)
            print(f"Restored {target} from the copy.")
        lost = self._list_lost()
        if lost:
            raise InstallerError(f"Plugin data differs from the copy: {lost[0][1]}.")
        if self.is_pending:
            self.copy_directory = self._rename(
                self.copy_directory, "ctx-data.verified."
            )

    def recover(self) -> list[str]:
        """Restores after a failure if that is still due and tells where the copy is."""
        if self.copy_directory is None:
            return []
        if not self.is_pending:
            return [f"Plugin data was verified; a copy stays in {self.copy_directory}."]
        try:
            self.restore_and_verify()
        except (InstallerError, OSError, KeyboardInterrupt) as error:
            reason = str(error) or "interrupted"
            return [
                f"Plugin data could not be restored ({reason}). The next run restores "
                f"it first, from {self.copy_directory}."
            ]
        return [f"Plugin data is intact; a copy stays in {self.copy_directory}."]

    def discard(self) -> None:
        if self.copy_directory is None:
            return
        shutil.rmtree(self.copy_directory)
        self.copy_directory = None

    @classmethod
    def _rename(cls, directory: Path, prefix: str) -> Path:
        target = directory.with_name(prefix + directory.name.rpartition(".")[2])
        os.rename(directory, target)
        return target

    def _list_pending(self) -> list[Path]:
        directory = self.layout.data_copy_directory
        if not PathWalker.is_present(directory):
            return []
        pending = []
        for name in sorted(os.listdir(directory)):
            if name.startswith(DataGuard.PENDING_PREFIX):
                pending.append(directory / name)
        return pending

    def _list_lost(self) -> list[tuple[Path, Path]]:
        if self.copy_directory is None:
            return []
        lost = []
        copied = self.copy_directory / "data"
        for current, _, files in os.walk(copied, onerror=PathWalker.stop_walk):
            for name in files:
                saved = Path(current) / name
                target = self.layout.data_directory / saved.relative_to(copied)
                if not self._is_preserved(saved, target):
                    lost.append((saved, target))
        return lost

    @classmethod
    def _is_preserved(cls, saved: Path, target: Path) -> bool:
        if not target.is_file():
            return False
        old = saved.read_bytes()
        new = target.read_bytes()
        if old == new:
            return True
        # A running session appends to its ledger file, maybe half a line so far.
        return target.suffix == ".jsonl" and new.startswith(old)

    @classmethod
    def _restore_file(cls, saved: Path, target: Path) -> None:
        content = cls._build_restored(saved, target)
        target.parent.mkdir(parents=True, exist_ok=True)
        # Not .jsonl, so a left-over file is never read as a ledger.
        temporary = target.with_name(f".restore.{target.name}.new")
        try:
            temporary.write_bytes(content)
            shutil.copymode(saved, temporary)
            os.replace(temporary, target)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise

    @classmethod
    def _build_restored(cls, saved: Path, target: Path) -> bytes:
        old = saved.read_bytes()
        if target.suffix != ".jsonl" or not target.is_file():
            return old
        new = target.read_bytes()
        if old.startswith(new):
            return old
        # A session started a new file where the old one was: its lines follow.
        if old and not old.endswith(b"\n"):
            old += b"\n"
        return old + new
