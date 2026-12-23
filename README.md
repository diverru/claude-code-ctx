# ctx

A Claude Code mod that replaces the full-summary compaction with an edit of the history. The session's own model
condenses finished work into notes and hides old large tool outputs; the rest stays word for word. Two tools let the
model read a hidden output or a condensed stretch back from the transcript (`recall`) and compact when it is done with
something (`hide`). Profile `a` and profile `b` use different wording for the same behaviour.

Developed against Claude Code 2.1.341 to 2.1.354. Details: [ctx/AGENTS.md](ctx/AGENTS.md); measurements:
[docs/compaction.md](docs/compaction.md).

## Install

Pick one way:

| Who | How | Password |
|---|---|---|
| A personal login (Pro, Max), one account | `/plugin` in Claude Code, below | no |
| Several personal accounts on one Mac that share their plugins | the installer | no |
| A Team or Enterprise login | the installer with `--managed` | yes (`sudo`) |

On a Team or Enterprise login the built-in guard skips the compaction hook of a personal mod, so a mod installed the
first two ways cannot edit the history there. `--managed` makes `ctx` the organization's mod on that Mac. It changes the Mac's managed settings,
so ask your organization's administrator first.

Use `/plugin` or the installer, not both: the installer refuses a `claude-code-ctx` marketplace it did not create.

### With /plugin

```
/plugin marketplace add diverru/claude-code-ctx
/plugin install ctx@claude-code-ctx
```

### With the installer (macOS)

It installs what is on `origin/main` of your clone and gives each account a profile. `~/.claude/plugins/` and
`~/.claude/settings.json` must exist before you run it, and every config folder you give it must use those two (in
another folder, make them symlinks).

```sh
git clone https://github.com/diverru/claude-code-ctx.git
cd claude-code-ctx
python3 -m venv .venv                  # Python 3.11.4 or newer
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m ctx_installer a="$HOME/.claude"
```

Add `b=<config folder>` for a second account and `--claude <path>` when `claude` is not on `PATH`. Add `--managed` for
the organization's mod: it asks for confirmation, then uses `sudo`. `--unmanaged` removes the organization's copy and
goes back to the personal install.

## See what it did

`/ctx-stats [full] [days]` in a session shows the compactions, what they cost and the cache misses.

For a report that also reads the transcripts, run this from a clone set up as above:

```sh
.venv/bin/python -m ctx_report ~/.claude/plugins/data/ctx-claude-code-ctx ~/.claude
```

It prints session ids, transcript paths and numbers, no conversation text, and writes nothing.

## License

[MIT](LICENSE)
