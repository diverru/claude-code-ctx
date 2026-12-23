"""A fake machine for the ctx installer tests: temporary home, accounts, git and claude."""

import contextlib
import io
import json
import os
import shutil
import tarfile
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ctx_installer.command import InstallerCommand
from ctx_installer.errors import CommandError
from ctx_installer.records import InstallLayout, ManagedLayout
from ctx_installer.runner import CommandRunner
from ctx_installer.terminal import Terminal


class ProcessDeath(BaseException):
    """The installer process is gone: nothing in it runs afterwards."""


class FakeTerminal(Terminal):
    def __init__(self) -> None:
        self.is_confirming = True
        self.questions: list[str] = []
        self.on_question: Callable[[], None] | None = None

    def ask_confirmation(self, question: str) -> bool:
        self.questions.append(question)
        if self.on_question is not None:
            self.on_question()
        return self.is_confirming


class FakeRunner(CommandRunner):
    """Answers git, mimics what claude does and runs sudo calls in the world."""

    SUDO = "/usr/bin/sudo"

    COMMIT = "0123456789abcdef0123456789abcdef01234567"
    SHORT_COMMIT = "0123456"

    def __init__(self, world: "InstallWorld") -> None:
        super().__init__(environment={})
        self.world = world
        self.git_calls: list[list[str]] = []
        self.claude_calls: list[list[str]] = []
        self.claude_paths: list[str] = []
        self.claude_environments: list[dict[str, str]] = []
        self.failing_command: list[str] | None = None
        self.on_failure: Callable[[], None] | None = None
        self.is_install_corrupted = False
        self.enabled_plugins: dict[str, object] = {"ctx@claude-code-ctx": True}
        self.settings_key = "enabledPlugins"
        self.recorded_install_path: str | None = None
        self.recorded_version: str | None = None
        self.root_calls: list[list[str]] = []
        self.events: list[str] = []
        self.access_lists: dict[str, str] = {}
        self.failing_root_step: int | None = None
        self.root_failure: type[BaseException] = CommandError
        self.is_failing_after_effect = False
        self.is_root_copy_corrupted = False
        self.is_data_dropped_on_remove = False
        self.dying_command: list[str] | None = None
        self.interrupting_command: list[str] | None = None
        self.is_second_fetch_failing = False
        self.on_command: Callable[[list[str]], None] | None = None

    def capture(self, arguments: list[str]) -> bytes:
        if arguments[0] == "/bin/ls":
            entry = self.access_lists.get(arguments[2], "")
            return f"drwxr-xr-x  1 root  wheel  {arguments[2]}\n{entry}".encode()
        git_arguments = arguments[3:]
        self.git_calls.append(git_arguments)
        verb = git_arguments[0]
        fetches = [call for call in self.git_calls if call[0] == "fetch"]
        if verb == "fetch" and self.is_second_fetch_failing and len(fetches) > 1:
            raise CommandError("no network")
        if verb == "rev-parse" and git_arguments[1] == "--short":
            return (FakeRunner.SHORT_COMMIT + "\n").encode()
        if verb == "rev-parse":
            return (FakeRunner.COMMIT + "\n").encode()
        if verb == "cat-file" and not self.world.has_plugin_manifest:
            raise CommandError("missing")
        if verb == "show":
            if self.world.raw_plugin_manifest is not None:
                return self.world.raw_plugin_manifest
            return self.world.plugin_files[".claude-plugin/plugin.json"].encode()
        if verb == "archive":
            return self.world.build_archive()
        return b""

    def feed(self, arguments: list[str], data: bytes) -> None:
        self._run_root(arguments, data)

    def execute(self, arguments: list[str], environment: dict[str, str]) -> None:
        if arguments[0] == FakeRunner.SUDO:
            self._run_root(arguments, b"")
            return
        command = arguments[1:]
        self.claude_paths.append(arguments[0])
        self.claude_calls.append(command)
        self.claude_environments.append(environment)
        self.events.append(" ".join(command))
        if self.on_command is not None:
            self.on_command(command)
        if self._is_matching(command, self.interrupting_command):
            raise KeyboardInterrupt
        is_failing = self._is_matching(command, self.failing_command)
        if is_failing:
            if self.on_failure is not None:
                self.on_failure()
            if not self.is_failing_after_effect:
                raise CommandError("claude failed")
        handlers = {
            "uninstall": self._uninstall,
            "marketplace": self._change_marketplace,
            "install": self._install,
        }
        handler = handlers.get(command[1])
        if command[0] == "plugin" and handler is not None:
            handler(command)
        if self._is_matching(command, self.dying_command):
            raise ProcessDeath
        if is_failing:
            raise CommandError("claude failed")

    @classmethod
    def _is_matching(cls, command: list[str], prefix: list[str] | None) -> bool:
        return prefix is not None and command[: len(prefix)] == prefix

    def _run_root(self, arguments: list[str], data: bytes) -> None:
        assert arguments[0] == FakeRunner.SUDO
        command = arguments[1:]
        step = len(self.root_calls)
        self.root_calls.append(command)
        self.events.append(f"sudo {command[0]}")
        is_failing = step == self.failing_root_step
        if is_failing and not self.is_failing_after_effect:
            raise self.root_failure("sudo failed")
        self._apply_root(command, data)
        if is_failing:
            raise self.root_failure("sudo failed")

    def _apply_root(self, command: list[str], data: bytes) -> None:
        tool, *rest = command
        if tool == "/usr/bin/install":
            assert rest[:7] == ["-d", "-o", "root", "-g", "wheel", "-m", "0755"]
            for name in rest[7:]:
                self._make_directory(Path(name))
        elif tool == "/usr/bin/tar":
            assert rest[:4] == ["-x", "-f", "-", "-C"]
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
                tar.extractall(rest[4], filter="fully_trusted")
            if self.is_root_copy_corrupted:
                (Path(rest[4]) / "hooks/register.ts").write_text("tampered")
        elif tool == "/usr/sbin/chown":
            assert rest[0] in ("-R", "-h") and rest[1] == "root:wheel"
        elif tool == "/bin/chmod" and rest[0] == "-R":
            assert rest[1] == "u=rwX,go=rX"
            top = Path(rest[2])
            top.chmod(0o755)
            for path in top.rglob("*"):
                path.chmod(0o755 if path.is_dir() else 0o644)
        elif tool == "/bin/chmod":
            assert rest[0] == "-h"
            Path(rest[2]).chmod(int(rest[1], 8))
        elif tool == "/usr/bin/tee":
            target = Path(rest[0])
            target.write_bytes(data)
            # The installer runs with umask 077.
            target.chmod(0o600)
        elif tool == "/bin/mv":
            assert rest[0] == "-f"
            os.replace(rest[1], rest[2])
        elif tool == "/bin/rm" and rest[0] == "-f":
            for name in rest[1:]:
                Path(name).unlink(missing_ok=True)
        elif tool == "/bin/rm":
            assert rest[0] == "-rf"
            for name in rest[1:]:
                shutil.rmtree(name)
        else:
            raise AssertionError(f"Unknown root command: {command}")

    def _make_directory(self, path: Path) -> None:
        assert path.parent.is_dir()
        path.mkdir(exist_ok=True)
        path.chmod(0o755)

    def _uninstall(self, command: list[str]) -> None:
        shutil.rmtree(self.world.layout.plugins_directory / "cache", ignore_errors=True)
        records = self.world.read_records()
        kept = [
            entry
            for entry in records.pop("ctx@claude-code-ctx", [])
            if entry["scope"] != "user"
        ]
        if kept:
            records["ctx@claude-code-ctx"] = kept
        self.world.write_records(records)
        if "--keep-data" not in command:
            shutil.rmtree(self.world.layout.data_directory, ignore_errors=True)

    def _change_marketplace(self, command: list[str]) -> None:
        layout = self.world.layout
        if command[2] == "add":
            self.world.write_json(
                layout.known_file,
                {
                    "claude-code-ctx": {
                        "source": {"source": "directory", "path": command[3]}
                    }
                },
            )
            return
        if command[2] != "remove":
            return
        if self.world.managed_layout.drop_in_file.exists():
            return
        self.world.write_json(layout.known_file, {})
        records = self.world.read_records()
        listed = [key for key in records if key.endswith("@claude-code-ctx")]
        for key in listed:
            del records[key]
        self.world.write_records(records)
        if listed or self.is_data_dropped_on_remove:
            shutil.rmtree(layout.data_directory, ignore_errors=True)

    def _install(self, command: list[str]) -> None:
        layout = self.world.layout
        manifest = self.world.read_json(layout.manifest_file)
        stage = layout.marketplace_directory / manifest["plugins"][0]["source"][2:]
        version = self.world.version
        install_path = layout.plugins_directory / f"cache/claude-code-ctx/ctx/{version}"
        shutil.copytree(stage, install_path, dirs_exist_ok=True)
        (install_path / ".in_use").write_text("1")
        (install_path / "types").mkdir(exist_ok=True)
        (install_path / "types/generated.d.ts").write_text("x")
        if self.is_install_corrupted:
            (install_path / "hooks/register.ts").write_text("tampered")
        records = self.world.read_records()
        records.setdefault("ctx@claude-code-ctx", []).append(
            {
                "scope": "user",
                "version": self.recorded_version or version,
                "installPath": (
                    self.recorded_install_path
                    if self.recorded_install_path is not None
                    else str(install_path)
                ),
            }
        )
        self.world.write_records(records)
        self.world.write_json(
            layout.settings_file, {self.settings_key: self.enabled_plugins}
        )


class InstallWorld:
    """A temporary home with two account folders that share its plugins and settings."""

    def __init__(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(os.path.realpath(self.directory.name))
        self.home = self.root / "home"
        self.layout = InstallLayout.from_home(self.home)
        self.version = "1.2.3"
        self.has_plugin_manifest = True
        self.raw_plugin_manifest: bytes | None = None
        self.claude = self.root / "bin" / "claude"
        self.claude.parent.mkdir()
        self.claude.write_text("#!/bin/sh\n")
        self.claude.chmod(0o755)
        self.layout.plugins_directory.mkdir(parents=True)
        self.layout.settings_file.write_text("{}")
        self.account_a = self._make_account("account-a")
        self.account_b = self._make_account("account-b")
        self.managed_layout = self._make_system()
        self.terminal = FakeTerminal()
        self.plugin_files = {
            ".claude-plugin/plugin.json": json.dumps(
                {"name": "ctx", "version": self.version}
            ),
            "hooks/register.ts": "register",
            "README.md": "readme",
        }

    def cleanup(self) -> None:
        self.directory.cleanup()

    def set_version(self, version: str) -> None:
        self.version = version
        self.plugin_files[".claude-plugin/plugin.json"] = json.dumps(
            {"name": "ctx", "version": version}
        )

    def build_archive(self) -> bytes:
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as tar:
            for name, content in self.plugin_files.items():
                data = content.encode()
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return buffer.getvalue()

    def run(
        self,
        assignments: list[str],
        runner: FakeRunner,
        environment: dict[str, str] | None = None,
    ) -> tuple[int, str, str]:
        if environment is None:
            environment = {"PATH": str(self.claude.parent)}
        command = InstallerCommand(
            repository=self.root / "repository",
            home=self.home,
            environment=environment,
            working_directory=self.root,
            runner=runner,
            managed_layout=self.managed_layout,
            terminal=self.terminal,
        )
        output = io.StringIO()
        errors = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = command.run(assignments)
        return code, output.getvalue(), errors.getvalue()

    def write_json(self, path: Path, value: object) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))

    def read_json(self, path: Path) -> dict[str, Any]:
        return json.loads(path.read_text())

    def read_records(self) -> dict[str, list[dict[str, str]]]:
        if not self.layout.installed_file.exists():
            return {}
        return self.read_json(self.layout.installed_file)["plugins"]

    def write_records(self, records: dict[str, list[dict[str, str]]]) -> None:
        self.write_json(self.layout.installed_file, {"version": 2, "plugins": records})

    def list_root_stages(self) -> list[str]:
        paths = self.managed_layout.root_directory.glob("ctx-*")
        return sorted(path.name for path in paths)

    def list_data_copies(self) -> list[Path]:
        return sorted(self.layout.data_copy_directory.glob("ctx-data.*"))

    def read_data(self) -> dict[str, bytes]:
        directory = self.layout.data_directory
        return {
            str(path.relative_to(directory)): path.read_bytes()
            for path in directory.rglob("*")
            if path.is_file()
        }

    def _make_system(self) -> ManagedLayout:
        base = self.root / "system"
        for directory in (base, base / "Library", base / "Library/Application Support"):
            directory.mkdir()
            directory.chmod(0o755)
        return ManagedLayout.from_base(
            base, owner_id=os.getuid(), group_id=base.stat().st_gid
        )

    def list_stages(self) -> list[str]:
        names = []
        for path in self.layout.marketplace_directory.glob("ctx-*"):
            if not path.name.endswith(".ctx-installer"):
                names.append(path.name)
        return sorted(names)

    def _make_account(self, name: str) -> Path:
        account = self.root / name
        account.mkdir()
        (account / "plugins").symlink_to(self.layout.plugins_directory)
        (account / "settings.json").symlink_to(self.layout.settings_file)
        return account
