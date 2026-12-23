import json
import math
import os
import tempfile
from pathlib import Path
from typing import Any, TypeVar

from pydantic import BaseModel, ValidationError

from ctx_installer.errors import InstallerError, UnreadableFileError

ModelT = TypeVar("ModelT", bound=BaseModel)


class JsonDocument:
    """Reads one JSON value into a model, or writes one atomically."""

    @classmethod
    def parse(cls, text: str, model: type[ModelT], label: str) -> ModelT:
        try:
            value = json.loads(
                text, parse_constant=cls._reject_constant, parse_float=cls._parse_float
            )
        except ValueError as error:
            raise InstallerError(
                f"{label} is not exactly one finite JSON value."
            ) from error
        try:
            return model.model_validate(value)
        except ValidationError as error:
            raise InstallerError(
                f"{label} has an unexpected shape: {cls._describe(error)}."
            ) from error

    @classmethod
    def read(
        cls,
        path: Path,
        model: type[ModelT],
        label: str,
        default_text: str | None = None,
    ) -> ModelT:
        if default_text is not None and not path.exists():
            return cls.parse(default_text, model, label)
        try:
            text = path.read_text(encoding="utf-8")
        except OSError as error:
            raise UnreadableFileError(
                f"Cannot read {label} at {path}: {error.strerror}."
            ) from error
        except UnicodeDecodeError as error:
            raise UnreadableFileError(
                f"{label} at {path} is not UTF-8 text."
            ) from error
        return cls.parse(text, model, label)

    @classmethod
    def write(cls, target: Path, value: dict[str, Any], prefix: str) -> None:
        cls.write_text(target, cls.build_text(value), prefix)

    @classmethod
    def write_text(cls, target: Path, text: str, prefix: str) -> None:
        descriptor, temporary_name = tempfile.mkstemp(dir=target.parent, prefix=prefix)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(text)
            os.replace(temporary_name, target)
        except BaseException:
            Path(temporary_name).unlink(missing_ok=True)
            raise

    @classmethod
    def build_text(cls, value: dict[str, Any]) -> str:
        return json.dumps(value, indent=2, allow_nan=False) + "\n"

    @classmethod
    def _reject_constant(cls, text: str) -> float:
        raise ValueError(f"Non-finite number: {text}")

    @classmethod
    def _parse_float(cls, text: str) -> float:
        number = float(text)
        if not math.isfinite(number):
            raise ValueError(f"Non-finite number: {text}")
        return number

    @classmethod
    def _describe(cls, error: ValidationError) -> str:
        first = error.errors()[0]
        location = ".".join(str(part) for part in first["loc"]) or "top level"
        return f"{location}: {first['msg']}"
