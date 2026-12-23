import subprocess

from ctx_installer.errors import CommandError


class CommandRunner:
    """Runs git, claude and system tools; tests replace it with a fake."""

    def __init__(self, *, environment: dict[str, str]) -> None:
        self.environment = environment

    def capture(self, arguments: list[str]) -> bytes:
        completed = self._run(
            arguments,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            environment={},
        )
        return completed.stdout

    def execute(self, arguments: list[str], environment: dict[str, str]) -> None:
        self._run(arguments, stdout=None, stderr=None, environment=environment)

    def feed(self, arguments: list[str], data: bytes) -> None:
        self._run(
            arguments,
            stdout=subprocess.DEVNULL,
            stderr=None,
            environment={},
            data=data,
        )

    def _run(
        self,
        arguments: list[str],
        stdout: int | None,
        stderr: int | None,
        environment: dict[str, str],
        data: bytes | None = None,
    ) -> subprocess.CompletedProcess[bytes]:
        try:
            completed = subprocess.run(
                arguments,
                input=data,
                stdout=stdout,
                stderr=stderr,
                env={**self.environment, **environment},
                check=False,
            )
        except OSError as error:
            raise CommandError(
                f"Cannot run {arguments[0]}: {error.strerror}."
            ) from error
        if completed.returncode != 0:
            reason = (completed.stderr or b"").decode(errors="replace").strip()
            raise CommandError(
                f"Command failed with exit code {completed.returncode}: "
                f"{' '.join(arguments[:4])}. {reason[-500:]}".strip()
            )
        return completed
