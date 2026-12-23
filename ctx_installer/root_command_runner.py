from pathlib import Path

from ctx_installer.runner import CommandRunner


class RootCommandRunner:
    """Every command the installer runs as root: system tools with literal paths."""

    SUDO = "/usr/bin/sudo"
    OWNER = "root:wheel"

    def __init__(self, runner: CommandRunner) -> None:
        self.runner = runner

    def create_directories(self, directories: list[Path]) -> None:
        options = ["-d", "-o", "root", "-g", "wheel", "-m", "0755"]
        self._run(["/usr/bin/install", *options, *self._list_texts(directories)])

    def extract(self, archive: bytes, directory: Path) -> None:
        tar = ["/usr/bin/tar", "-x", "-f", "-", "-C", str(directory)]
        self.runner.feed([RootCommandRunner.SUDO, *tar], archive)

    def seal_tree(self, directory: Path) -> None:
        self._run(["/usr/sbin/chown", "-R", RootCommandRunner.OWNER, str(directory)])
        self._run(["/bin/chmod", "-R", "u=rwX,go=rX", str(directory)])

    def replace_file(self, *, target: Path, temporary: Path, text: str) -> None:
        # tee follows a link, so the name is freed first; -h keeps the rest on it.
        self.remove_files([temporary])
        tee = [RootCommandRunner.SUDO, "/usr/bin/tee", str(temporary)]
        self.runner.feed(tee, text.encode())
        self._run(["/usr/sbin/chown", "-h", RootCommandRunner.OWNER, str(temporary)])
        self._run(["/bin/chmod", "-h", "0644", str(temporary)])
        self._run(["/bin/mv", "-f", str(temporary), str(target)])

    def remove_files(self, files: list[Path]) -> None:
        self._run(["/bin/rm", "-f", *self._list_texts(files)])

    def remove_trees(self, directories: list[Path]) -> None:
        self._run(["/bin/rm", "-rf", *self._list_texts(directories)])

    def _run(self, arguments: list[str]) -> None:
        self.runner.execute([RootCommandRunner.SUDO, *arguments], {})

    @classmethod
    def _list_texts(cls, paths: list[Path]) -> list[str]:
        return [str(path) for path in paths]
