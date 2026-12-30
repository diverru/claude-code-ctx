# Claude Code compaction and the ctx mod

What a mod can change in Claude Code's compaction (2.1.341 to 2.1.354), and what the live checks of the ctx mod
([ctx/AGENTS.md](../ctx/AGENTS.md)) showed on 2026-12-21 and 2026-12-22. Sources: the type files the engine writes for
mods (2.1.341 and 2.1.354), the official documentation, three live sessions of 2.1.341 and three of 2.1.354, read from
their transcripts and debug logs.

## What a mod can do (2.1.341 types, static)

- A `session.compact` hook may return its own message list instead of the summary, or hand core a changed list to summarize.
  `$.session.compact()` starts the same compaction from a mod.
- `$.model.fork` sends the session's own last request plus one user message and shares the prompt cache; the answer stays out of
  the conversation. A different reasoning effort than the session's can cost a cache write of the whole conversation.
- `session.append` rewrites any row before it is stored, the cache-safe place to cut a fresh tool output. No event edits old
  history in place; every change of old rows goes through a compaction and one cache rewrite.
- A `session.append` rewrite of a tool result keeps the model's text but the stored record then lacks the result's text and
  drops other mods' `claude/plugins` meta; the context line of the mod pays this cost on every main-thread tool result.
- A plugin tool is listed to the model as `mcp__<plugin>__<name>`; a `tool.call` hook can answer it before the permission check.
  `tool_use_id` is reserved in a tool call's input.
- A plugin's data folder is `CLAUDE_PLUGIN_DATA` of `$.process.hookEnv()`, shared by every account that uses the install.
  `$.fs` has no append: a file is read and written whole. `ifVersion` serializes only sessions of one config directory, so the
  mod keeps one ledger file per session (one process, one writer) instead of one shared file.

## Live checks of the mod (2026-12-21, three sessions, single checks)

- Hiding works: one `/compact` hid four outputs (286 thousand characters) and kept the rest of the history word for word with
  411-character stubs; another hid one 175-thousand-character output; the model read it back with the recall tool, a regex
  search and then a 12-line range.
- Rejected design: rewriting the assistant row that carries a tool call. A rebuilt assistant row loses the engine's grouping of
  parallel tool calls (separate rows of one API message); every other result of that group was then sent as "Tool result
  missing due to internal error", unchanged results included. Rewriting only the user rows that hold tool results fixed it
  (two parallel reads, both hidden, both paired).
- Prompt pitfall: told to keep "data still to be used", the model kept the output the user had just asked for, and the core
  summary then dropped it. The prompt now says that hidden outputs can be recalled and that unhidden ones may be summarized.
- The engine prefixes a mod's log row with the plugin name; a `--plugin-dir` session hot-reloads the mod on every edit.

## Redraw after the mod's compaction (2026-12-21, observed on 2.1.341)

- Rows a `session.compact` hook returns become new rows after the compact boundary, each with a fresh uuid, and the
  classic terminal prints them again: the user sees the kept history twice. The summary row of Claude's own compaction
  carries `isCompactSummary` and `isVisibleInTranscriptOnly` in the transcript; `SessionMessage` has no such flags, so a
  mod cannot set them.
- Rejected: collapsing the copy with `ui.render` hooks. Four live attempts failed: module state is not seen by drawing,
  `$.state` did not help in the burst, and a row already printed to the scrollback stayed as it was. The redraw is accepted.

## Editing the whole history (2026-12-22, Claude Code 2.1.354, Opus 5.6)

- Opus 5.6 accepts an edited history from a mod: no error in two sessions. The API reported each thinking block after the first
  edited place as dropped (`input_transformations`: `thinking_dropped`, `prefix_binding_mismatch`; 2 and 11 blocks). Thinking
  produced after the edit stays. Hence the state note the mod appends.
- What large sessions consist of, by characters (307 sessions of two weeks): tool outputs over 4000 characters 30%, tool call
  inputs 20%, smaller outputs 20%, user text with inserted service text 14%, thinking 9%, assistant text 5%, summaries 2%.
  After the Bash output limit of 8000 characters, large outputs were 26% of one day's history (Read 15%, Bash 11%), so hiding outputs
  alone reaches about a quarter.
- One live check of the full edit, on a copy of a day-long session: 67 steps became 12 notes, one proposed cut was refused, the
  next request read 128 thousand tokens instead of 440 thousand. The notes were read in full against the known course of the
  work: no error found, and the session named the cause of a bug and the three rejected causes from its notes. Recall by a
  note's id returned a log line word for word. An automatic compaction with the full edit has not been observed yet.
- `$.model.fork` answers `nothing-to-fork` in a resumed session until its first request, so a manual `/compact` there has no
  model to ask.
- On a Team or Enterprise login the built-in guard (`cc-plugin-sec-default`) runs first and skips a personal mod's
  `session.compact` hook; its tools, `session.append` and `session.state` hooks run. The debug log says `session.compact bypassed by
  cc-plugin-sec-default (tier user); beneath runs`. The mod's own request then becomes a full core summary. The documented way is
  managed settings that make the mod the organization's own; on a Team plan console settings reach every member (see below).
- Cache cost over two weeks (49,746 main-thread requests): 11.1 billion tokens read, 181 million written. A pause of more than
  an hour preceded about 500 cold rewrites, 151 thousand tokens on average, 42% of everything written; compactions wrote 8%.
- FreeHand, the source of the idea ([arXiv 2612.02442](https://arxiv.org/abs/2612.02442)), measured no accuracy gain of self-managed
  context over compaction at 90% (67.5% and 67.7%; 57.1% and 56.8%) and 5 to 18% lower cost. It tested no multi-day sessions.

## Managed install on one Mac (2026-12-22, official documentation; one live install on 2.1.354)

- Live on a Team account, Opus 5.5: the guard stayed first, ctx ran in the `prepend` tier and answered `session.compact`,
  core never ran, the next request passed and recall returned the original line.
- With managed `enabledPlugins` on, the user-scope install record of the plugin was rewritten to scope `managed`
  (observed on 2.1.354). The user cannot enable, disable or uninstall a plugin that managed settings installed
  ([install and manage plugins](https://code.claude.com/docs/en/plugins/install)).
- Removing a marketplace from the last scope that declares it uninstalls every plugin installed from it and deletes their
  data where it can; `--scope` removes the declaration from one settings scope only
  ([plugin commands](https://code.claude.com/docs/en/plugins/cli-reference)).
- By default the managed tier takes the first source that delivers a policy key, server-managed settings first, apart from
  listed per-key exceptions, so server-managed settings with any policy key leave the plugin keys of file-based managed
  settings unread ([server-managed settings](https://code.claude.com/docs/en/server-managed-settings)).

## Claude's own compaction, measured (2026-12-22, 30 days of one user's transcripts)

- 297 of 301 compactions were automatic. 291 of them were idle compactions, 50 to 65 minutes after the last request, from
  200k tokens (median 253k before); the other 6 came from a full window (566k to 966k). In 16 of the 291 the user was back
  within an hour of the last request, so before the one-hour cache would have expired.
- It ends at about 95k tokens whatever the size before (medians 95k, 95k and 96k for 200-250k, 250-350k and 350-600k): the
  first request reads 25k and writes 70k. After 10 requests the history is 109k (median). The summary has 14k characters.
  95 requests (median) come before the next compaction.
- The mod's first four automatic compactions ended at 133k to 185k tokens.
- `/ctx-stats` compares the mod with these numbers (`hooks/cost.ts`); they are medians, not a run over the same history.
  `python -m ctx_report` measures them again.
- The condensed characters / 4 understate what a compaction of the mod removed: by the request sizes before and after it,
  1.2 to 2.5 times as much (six compactions of 2026-12-22, for example 150k tokens against 61k and 279k against 141k).
  Costs take the size of the first request after the compaction. The mod's size check after an edit takes the share of
  the characters the edit kept, of the tokens before it.
- One compaction of 2026-12-22 at 926k tokens in a 1M window cut 424 steps and removed 1.31M of about 1.74M visible
  characters. Subtracting characters / 4 from the tokens gave about 598k, so the edited history went to core, whose summary
  replaced the notes; by the share of characters about 230-300k were left.

## A day with 0.4.1 (2026-12-23, two accounts, Claude Code 2.1.354)

- Eleven compactions stood in ten sessions (four by hand, three automatic, four by the agent) and none went to core's summary.
  After a manual one the engine still prints `Compacted (ctrl+o to see full summary)`. A `session.compact` result has no field
  for that text (2.1.341 types), so the mod's own log line says that core's summary was not used.
- The first four with a request after them left 105k to 126k tokens. A fresh session of the same setup starts at about 80k
  (system prompt, tools, instructions, skills), so most of what is left is not history.
- The size check after an edit reads low: it estimated 46k and 19k where the first requests had 114k and 126k. It scales the
  fixed prompt by the share of characters kept too. The estimates were at most 9% of the window, so the 80% limit was not reached.
- One account got no idle compaction in any of ten pauses of over an hour with more than 200k tokens, from 2026-12-22 on. It
  began before the mod was installed there and on 2.1.341; the other account, with the same settings, still got them. The cause is unknown.

## What the kept user text holds (2026-12-29)

Over 133 compactions of one user's week:

- Of the user-side text they kept, 62% was background task notifications (mostly final reports of subagents), 17% messages of
  other agents, 15% the person's own messages and 6% other inserts. Notifications were 36% of all characters kept.
- Claude Code writes a notification delivered between turns as a user row, so keeping user rows word for word kept them all.
- One that arrives while the model works is an attachment row instead (`queued_command`, mode `task-notification`), which the
  compaction hook is not shown. It goes with the history around it: of 243 such notifications before a compaction, 3 stayed.
  In one user's transcripts of a week (2026-12-30), 445 of 449 stood right after a tool result and 448 right before an
  assistant row. In the three cases over two weeks where a compaction of the mod cut only one of those two sides, the
  notification stayed exactly when the row before it did. A message a person sends while the model works is such a row too
  (below).
- All 3759 kept copies of notifications had an original row with the same text in the transcript, so recall can give them back.
- A task id repeats (a resumed subagent reports several times). The pair of task id and tool-use id was unique in 1379 of
  1379 notifications that had both; a few have no tool-use id.

## What happens to messages sent while the model works (2026-12-30)

A message sent during a turn is an attachment row (`queued_command`, mode `prompt` or `task-notification`), not a user row,
and `session.compact` is not shown it. In one week 192 messages of people and 98 of other agents left the context at a
compaction without the model being told. Over 140 compactions of the mod:

- 560 queued rows; every one had a tool result row before it in its segment (534 directly, the rest with a meta user row or
  a reply text between), and every prompt was a string.
- Judged by the nearest tool result before it: cut, the message was gone (all but 13 whose text also stood elsewhere); kept
  unchanged, the message stayed; stubbed (1 case), it was gone.
- Every prompt not written by a person carries its own envelope (`<agent-message>`, `<task-notification>`), so its text is
  safe as a user row.
- Claude's own compaction may keep a segment before its `compact_boundary` row (`preservedSegment`) without writing it
  again; none of 264 such rows held a queued row. The mod's compactions write what they keep again after the boundary.
- A queued row behind a user row that is neither a tool result nor meta travels with that row, so the mod anchors it to no
  result; a meta row (a skill's text after its result) does not carry it off the result. A restored row goes to the first
  unit end, from its anchor's unit on, where no earlier call is answered at or after it.
- In 6 of 108 compactions with such messages one lay more than 16 MiB from the end of the transcript, the farthest 29.5 MiB.

## Open questions

- Savings over a long real session and how often the model recalls a hidden output are not measured.
- Whether condensed history keeps a session of several days on track better than the core summary is not measured.
