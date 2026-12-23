# Working in this repository

`ctx` is a Claude Code mod that condenses finished work instead of summarizing the whole history. This repository holds
the mod, its installer for macOS and a report on its compactions.

## Commands

From the repository root, with a virtual environment of Python 3.11.4 or newer:

```sh
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests -t .
black --check .
ruff check
python -m ctx_report <plugin data folder> <account folder>...
```

`python -m ctx_installer` changes the machine it runs on: only its owner runs it, from a terminal. An agent never runs
it or the `claude` binary. Building, testing and linting do not permit installing anything.

## Layout

- `ctx/`: the mod, TypeScript, with its tests beside the hooks; see [ctx/AGENTS.md](ctx/AGENTS.md).
- `.claude-plugin/marketplace.json`: the marketplace that lets `/plugin marketplace add` install `ctx/`.
- `ctx_installer/`: `python -m ctx_installer`, which installs the mod from `origin/main` for accounts that share their
  plugins, as a personal or an organization's mod.
- `ctx_report/`: `python -m ctx_report`, which reads the mod's ledger and the transcripts and writes nothing.
- `tests/`: the Python tests of the installer and the report. The mod's own tests run with `claude plugin test`.
- `docs/compaction.md`: what was measured and established about Claude Code compaction and the mod.

## Repository rules

- Keep all repository prose, comments and CLI messages in English.
- The repository is public: no machine paths, home directories, account or session identifiers, names of people or
  companies, or transcript text in code, tests, docs or commit messages. Use neutral examples.
- Instructions live in `AGENTS.md` files and describe the current state only. A finding (what was measured, tried and
  failed) goes to `docs/compaction.md` with its date, in the change that produced it.
- The mod's version is in `ctx/.claude-plugin/plugin.json`.

## Python code standards

These rules cover all Python code in the repository. Apply them to every module you edit or refactor. A refactor
migrates every caller and leaves no alias. External interfaces stay unchanged unless the task changes them:
`python -m` commands and their arguments, the plugin's identity, and the formats of the files the mod, the installer and
the report share.

### Structure

- Put logic in classes, one class with logic per module. A module-level function
  is allowed only as a `main()` entry point. Constants go at the top of the module
  or directly after the class docstring.
- Data-only types of one package (dataclasses, `StrEnum`s, exception classes,
  constant holders, with at most trivial helpers) share one module named for
  what they hold, such as `codes.py`, `records.py` or `errors.py`. Never give
  such a type a module of its own.
- Inside a package, module names do not repeat the package name: `ctx_report/renderer.py`,
  not `ctx_report/report_renderer.py`.
- Use `self` for instance behavior. A method that uses its own class is a
  `@classmethod` and calls `cls._helper()`, never the class name. A method
  called only from inside its class is a `@classmethod` even when it uses no
  class state; calls from tests do not count as outside. Use `@staticmethod`
  only for a method that uses no class state and production code calls from
  outside the class.
- No `global` and no mutable module state: pass dependencies through `__init__`
  or attributes. Do not use the walrus operator (`:=`) or nested conditional
  expressions; use a focused method with early returns.
- Use `StrEnum` for finite string modes and dataclasses for structured results.
  Several returned values are a dataclass; a tuple is acceptable only for an
  obvious pair or where the value must be hashable.
- Validate JSON records (files, messages, payloads) with a pydantic model
  (`ConfigDict(strict=True, extra="forbid")`, or `extra="allow"` for a file
  someone else writes), never with hand-written `isinstance`/key-set checks.
- Use keyword arguments for calls that supply more than three arguments.
- Keep every `__init__.py` empty. Tests live in `tests/`, never beside
  production modules; a module named `test_*` holds only tests.
- A stateless class that only groups related functions is fine; it is the
  normal home for code that would otherwise be free functions. Keep its methods
  short and focused.

### Names

- Method names start with a verb that describes the action: `get_*` for a
  returned value, `build_*`, `validate_*`, `read_*`, `write_*`. Boolean predicates
  start with `is_`, `has_`, `can_` or `should_`. A trivial side-effect-free noun
  accessor is an explicit `@property`. Names required by external protocols and
  framework hooks are exempt.
- Properties, attributes and dataclass fields are nouns, or boolean predicates
  with `is_`, `has_`, `can_` or `should_`. Never a verb or participle: `passed`
  becomes `is_passed`, `adopted` becomes `is_adopted`. A method is never named
  like a property: every method name contains its verb (`get_status`, not `status`).
- Use full descriptive names without abbreviations and PEP 8 case. A class name
  is a singular role noun (`ManifestStore`, `ReleasePreparer`); its module is
  singular too. Exception names end with `Error`.

### Types and imports

- Annotate every parameter and return value, except the return of `__init__`
  and test methods. Use `X | None` and built-in generics; use `typing` only for
  what built-ins cannot express.
- Imports are absolute from the package root, at the top of the file, and import
  only the needed names. A local import is allowed only to break a real import
  cycle or to keep an optional dependency lazy.
- Every module lives in a package and is imported by its full package path
  (`from ctx_installer.records import InstallLayout`). Do not import a sibling
  file by its bare name and do not edit `sys.path` to reach code.
- Production packages never import `tests`.

### Errors and validation

- Fail fast on internal contracts: access a known key or field directly, without
  `.get` defaults or silent fallbacks for impossible states.
- Validate fully at trust boundaries: the engine's and the user's JSON files,
  managed settings, root-owned paths, command line arguments and git output. A
  refactor never weakens these checks. Keep explicit checks for filesystem state
  and cross-field rules.
- Raise specific exception types, keep `except` blocks narrow, and chain a
  translated exception with `raise ... from error`.
- Report operational failures with their stage and, when applicable, errno and the
  affected local path. Keep raw exception text, request contents and secrets out of logs.

### Comments

- Prefer self-documenting names to comments. Comment only why: a business rule,
  an external constraint, a pitfall. At most three lines, no banners, no history,
  no description of what the code deliberately does not do.

### Tooling

Format with `black .` and lint with `ruff check` from the repository root, using
the versions pinned in `requirements-dev.txt`.
