# ctx

A Claude Code mod (a plugin of function hooks, hooks module API of Claude Code 2.1.341). The plugin name is
the neutral `ctx`, so the model sees `mcp__ctx__<tool>`.
It replaces the full-summary compaction with a model-guided edit of the history: the session's model condenses finished work into
notes of its own and hides old large tool outputs.

## What it does

- It hooks `session.compact` for every trigger (manual, auto, plugin, precompute).
- It does nothing for a subagent or a fork (`agentId` is set).
- The **pending start** is the first row of the last response: the fork has not seen it or anything after it, so nothing
  from it on is offered or changed, the state note stands right before it and the size estimate counts from it. Claude
  Code writes results between the assistant rows of one streamed response, so `hooks/pending.ts` reads the last
  main-thread reply (`message.id`) from the last 32 MiB of the transcript (a hook's CPU budget; the same scan collects
  the queued messages), takes the first message that holds one of its calls (a reply without calls: the last assistant
  row) and goes back over the assistant rows beside it. The transcript may lag, so the start then moves back while a call
  before it has its result at or after it.
- `hooks/steps.ts` splits the messages before the pending start into units: a **step** is a run of consecutive assistant
  rows plus the result-only user rows after it; a **user** unit is a user row with text of its own; a **note** and a
  **state** are user rows without tool results that open with the complete header line this mod writes (a note's carries
  its two ids). A row that only begins like a header is the user's. A **report** is a user row without tool results whose
  whole text, trailing whitespace aside, is one `<task-notification>` with a task id and a tool-use id: the result of a
  background task, delivered between turns. Its id is `<task-id>@<tool-use-id>`; neither part is unique alone, and only
  the tool-use id holds no `@`. A notification without a tool-use id, or with text around it, is a user unit. A message
  that arrives while the model works is an attachment row (`queued_command`) instead: the compaction hook is not shown
  it, so it is no unit. A step can be cut only when every call in it has its result in it, every result its call, and no
  earlier call is answered from it or after it (the late result of a streamed response: a note there would part the two);
  a row that mixes words and results therefore fixes the step it answers.
- It asks the session's own model (`$.model.fork`, no `effort`, so the prompt cache is shared) with one prompt that lists every
  unit (number, kind, size in characters, tools with input heads, a report's summary or a text head, each line bounded) and the
  compaction's `instructions` as guidance. The prompt says that a report is not the user's words and that a
  used one belongs in a cut. The reply must hold one JSON object with `cuts` (each `from`/`to`/`note`), `hide` and
  `state`. A reply that is JSON as a whole must be that object; otherwise the outer object is taken from the prose or
  code fence around it.
- `hooks/edit.ts` refuses the whole reply only when its structure cannot be trusted, with the code the ledger records:
  `bad-reply` (not JSON, wrong shape), `bad-range` (a number out of bounds or `from` over `to`), `overlap`. Anything else is
  local, and the rest of the reply applies. A cut is dropped (counted in `droppedCuts` and named in the log line) when its note
  is empty, it holds a step that cannot be cut, it holds no step with a tool call, note or report, or its note row is not shorter
  than what it replaces. A number under `hide` is ignored when it is not a step or lies inside an applied cut (inside a dropped one
  it still counts). Cuts proposed, none applied and nothing hidden is `no-valid-cut`.
- A cut removes its steps, notes and reports and puts one user row at the first of them: the header says it is the
  assistant's own note, not the user's words, and gives the recall id `<first>..<last>`, each end a tool_use_id or a
  report id. User units inside the range stay, word for word, and the queued messages of the removed rows come back
  (below). Edge steps without a tool call are trimmed off the range and stay. Cutting an earlier note folds it into the
  new one, whose ids span both. A report outside every cut stays word for word.
- A step under `hide` stays, and its outputs over 4000 characters become one-line stubs with size, tool, input head, id and how to
  get them back. Only the user's tool_result rows are rewritten, never an assistant row (a rebuilt assistant row breaks the
  engine's grouping of parallel tool_use rows). A changed message loses its engine `handle`; every other one keeps it.
- The engine keeps a queued message only with the row before it, so the edit gives back those it would drop. The tail
  scan collects the `queued_command` attachment rows of the current history (a `compact_boundary` row drops the earlier
  ones: what the mod's compaction keeps is written again after it; Claude's own may keep a segment before it, which then
  counts as gone), sidechain rows aside. Each is anchored to the last main-thread tool result before it, unless a
  main-thread user row that is neither a result nor meta stands between (the message travels with that row, which stays);
  meta rows and assistant rows do not count. When a cut removes the message holding that result or `hide` rebuilds it,
  the queued text becomes a user row, word for word and without a header, at the first unit end, from the unit that holds
  the result on, where no earlier call is answered at or after it, so that it never parts a call from its result. At one
  place the restored rows stand before a note, then the state note. A message whose result stays untouched, is unknown or
  is pending gets no row, and neither does a prompt without text (of a prompt of blocks the text blocks count) or a task
  report with both ids whose result a cut removes: recall prints it under the note. A rebuilt result has no note, so
  there the report comes back too. In the next compaction a restored row is classified by its text: a user unit, and a
  report restored beside a stub a report unit. The history held these characters before the edit, so `savedChars`, the
  size check and `charsBefore` (`userText` or what the text is) count them there too.
- With any change, one state note (current goal, open hypothesis, next step) stands right before the pending response (the fork
  has not seen that response, so the note must not read as newer than it), and the earlier state notes the fork saw are dropped.
  A reply with an empty state adds none and keeps the earlier one.
- An edit that does not make the history shorter (net of notes and the state note) does not stand: `no-saving`.
- The compaction window is `rawMaxTokens` of the usage breakdown, else the model window. The size
  before the edit is the tokens the last response read (`context.tokens`, plus the characters / 4 of
  the rows from the first assistant row of the last response onward, which that figure does not hold; else the breakdown
  total). The size after it is that times the share of the characters the edit kept, since thinking takes tokens and has
  no characters; without either figure it is the edited messages' characters / 4. Up to 80% of the window the edited
  history is the result: core's summary only helps when there is no room to work. Above it core summarizes the edited
  history (`next` with the new messages).
- One log line says the outcome (cut, hidden and saved, or the same and handed to core). The line of an edited history
  that stands also says that it was condensed and Claude's own summary was not used; on a
  `precompute` every line goes to the debug log only.
- The line of an applied edit, whether it stands or core then summarized it, ends with the characters of history text
  left and the reduction, `100 * (before - after) / before`. Both count the whole message list as `countChars` does
  (text, tool inputs, tool outputs; notes, stubs, the state note and core's summary included), so `before` is what
  `savedChars` counts from. They are UTF-16 code units, not tokens, and say nothing about how full the window is: the
  system prompt, tool definitions, thinking and images are not in the messages, nor is a queued message whose anchor row
  stays untouched. After core has summarized, the size is that of the messages core returned (the line says `increased`
  when they are longer than the history was), while the saved characters stay the edit's own. A compaction whose edit was
  not applied logs no size.
- A fork that gives no answer, a refused reply, `no-valid-cut`, `no-saving` and an error while planning log one line and hand the unchanged
  compaction to core. A reply with no cuts and nothing to hide, and a history with nothing to cut or hide, hand it to core
  unchanged too, each with one line saying which it was. A failure of core itself
  reaches the engine as core raised it. The mod must never break compaction.
- One exception: a `manual` compaction whose fork answers `nothing-to-fork` (a resumed session that has sent no request yet)
  compacts nothing and returns `{ skip }` telling the person to send a message and run `/compact` again. Core would summarize
  the whole history; after one request the mod can edit it. Every other trigger and fork failure goes to core.
- The mod's own request (a `plugin`-trigger compaction whose `next.origin.plugin` is this plugin,
  which the host sets from the call's environment: the hide tool's) edits and never summarizes: no size check, it never calls `next`,
  returns the edited history even when it is still large, and returns `{ skip: reason }` when nothing
  changed or the fork failed. Any other compaction, another plugin's `plugin` trigger included,
  takes the normal path.

## The context line and the hide tool

- `hooks/context.ts` appends the context line `[context: <K>k of <W>k tokens]` to every tool result of the main
  conversation (`session.append`, door `tool-result`; a subagent's rows are left alone). K is
  `context.tokens` of `$.session.usage()`, the input of the last request; W is the model window,
  because the per-row call skips the breakdown.
  No line when K or W is unknown; a result of images only gets none. Recall strips the line, which
  the writer puts after a newline, from the original text. A tool output whose real last line is
  exactly such a line loses it in recall: that terminal line is reserved.
- Cost: the rewrite goes through `session.append`, so the stored record of such a result lacks its
  text and drops other mods' `claude/plugins` meta. The mod reads neither; another mod or tool that reads them does
  not find them.
- After the mod's own compaction the classic terminal prints the returned history again under the
  boundary; a mod cannot mark rows as ctrl+o-only and a `ui.render` answer does not reach rows printed in
  that burst. This is accepted.
- `hooks/register.ts` holds the only `session.start` hook: it registers the two tools with literal
  names (the engine reads them from the source; a second unmatched hook on one event throws) and the `ctx-stats` command.
  `session.append`, `session.state`, `session.compact`, `session.load`, `session.end`, `turn.step` and `turn.complete` are each
  hooked once.
- `hooks/hide.ts` serves the hide tool (`mcp__ctx__hide`, answered at `tool.call`,
  not deferred) with one optional input, the text to keep (`keep`). It answers "queued" at once and records the request in
  memory; several calls before idle merge their keep texts with "; ". Compaction is rejected while a
  turn runs, so the request runs when `session.state` reports `idle`: `$.session.compact({ instructions })`,
  then the request is cleared. The request is also dropped on `session.load` (resume, clear, branch),
  on `session.end` and when any non-precompute compaction of the main thread runs, is lost on a mod
  reload and waits while a background agent keeps the session busy. The main thread only.
- On some accounts the engine skips a personal mod's compaction hook, so the hide tool's compaction is a full summary. The
  mod learns it from that request: the hook marks that it ran, and a `$.session.compact` that resolved without the mark turns
  the hide tool off until the next `session.start` (one log line; the tool answers with a deny and queues
  nothing). A rejected call and a `{ skip }` say nothing about the hook. Recall, the context line and stats stay.

## The recall tool

- `hooks/recall.ts` serves the recall tool (`mcp__ctx__recall`), registered by `hooks/register.ts` at
  `session.start` (`isDeferred: false`, `isReadOnly`).
- It is answered at `tool.call`, ahead of the permission check, so a recall asks no permission.
- Input (`id`, `pattern`, `offset`, `limit`, `char_offset`): the id of a hidden output (its
  tool_use_id; the name `tool_use_id` is reserved in a tool call) or of a note (`<first>..<last>`), an optional regular expression (JavaScript), a 1-based line to
  start at, a count and a character to start at within one long line.
- Without `pattern`: lines from `offset` until `limit` lines (default 400, at most 2000) or the reply
  cap of 20000 characters of line text. A line that does not fit is served in parts: `char_offset`
  (0-based, for the `offset` line) reads on, and the last line of the reply gives the exact call.
- With `pattern`: the search runs from `offset` to the end and `limit` caps the matches (default
  200, at most 2000). Each match shows at most 300 characters starting a little before the match,
  with its line number and, when cut, the line length. `char_offset` is refused with a pattern.
- The source is the session transcript file (`$.session.info().transcriptPath`), read through
  `$.fs` in 4 MiB byte ranges by `hooks/transcript.ts`. `$.session.messages` is not used: it holds only the rows since the
  last compaction. For an output id the tool takes the first `tool_result` row with the id that is not a stub.
- For a note's id `hooks/replay.ts` renders the transcript from the step of the first call to the result of the last one:
  assistant text, each call with its full input (a string input as it is, so it reads by lines), each result and each
  task report, each under a label. Either end may be a report instead of a call: a stretch that starts on one takes no
  rows before it, and one that ends on one waits for open results as after a last result. A report that came mid-turn is
  read from its attachment row, also right behind the last row of the stretch, meta rows between included; a queued
  message that is no task notification is not one. Thinking, user words, sidechain rows, repeated uuids and repeated
  calls, results or reports are skipped, and so is a text the same reply (`message.id`) already gave: a compaction writes
  the kept rows again under fresh uuids. So are the calls, replies and reports of rows before the stretch, which such a
  copy can put inside it; call and reply ids are matched in the row text, unparsed, and only a row that may be a report
  is parsed. The reply of the first call keeps the text rows right before that call, and the texts it wrote earlier are
  left out too. The same paging applies. Recall scans the first 512 MiB of the transcript (an original row is older than
  its stub), reads through `getSessionTranscript`, and says so when it finds nothing in a larger file.
- A stub and a note promise the tool, so before the units are built the compaction calls `validateTranscriptForRecall`:
  the transcript path must be set and the file not over 512 MiB, otherwise nothing is changed.
- An unknown id, bad input or a missing transcript gives an error result, never a throw.

## Texts

`hooks/texts.ts` holds every text the model reads: the tool and field descriptions, the stub, the note and state headers,
the context line, the fork prompt with its unit kinds and reply keys, the labels of a recalled note, the hide answers and
the recall reply footers and error messages. Keep them short.

It also recognizes a background task's notification (for the compaction and recall alike) and the stubs, notes, state notes
and context line of an earlier format, which old transcripts hold: recall skips those stubs and strips that line, and a
compaction reads those notes and state notes as its own. Nothing writes that format. A stub is known by its prefix alone.

## The ledger, the totals and the stats command

Two files per session in the plugin data folder (`CLAUDE_PLUGIN_DATA` from `$.process.hookEnv()`, shared by every account
that uses the install), both numbers and closed names only, never model or tool text.

### Ledger

- `ledger/<sessionId>.jsonl`, one JSON line per event: `compaction` (`timestamp`, `sessionId`, `transcriptPath`, `trigger` manual|auto|precompute|plugin|own, `outcome`
  stands|core|core-skip|kept-all|no-candidates|`fallback:<reason>`|skip, `isSummarized`, `offered`, `hidden`, `savedChars`, `cuts`, `cutSteps`, `cutReports`, `noteChars`, `droppedCuts`, `contextTokens?`, `window?`, `fork` usage `input`,
  `cacheRead`, `cacheWrite`, `output`; `forkMilliseconds?`, `proposedCuts?`; `sizeBefore?`, what the last request before it read and wrote, and `idleSeconds?` from that request to the fork's start;
  `charsBefore?` and `charsAfter?` by kind: `steps`, `toolOutputs`, `toolInputs`, `userText`, `reports`, `notes`, `state`), `after` (the first request after a
  compaction: `compactionAt`, its `read` and `write`, `seconds` since the compaction, `isCold`), `recall` (`returnedChars`, `compactionAt?` of the note or
  stub recalled), `hide` and `cache-miss` (`causes`, `cacheRead`, `cacheWrite`,
  `previousTokens?`, `model`, `idleSeconds?`). `offered` counts the units the model could act on,
  `hidden` the stubbed outputs, `cuts` the notes, `cutSteps` the steps and `cutReports` the reports they replaced, `noteChars` the size of the note rows;
  `droppedCuts` the proposed cuts that could not be applied, whatever the outcome; `savedChars` is net of stubs, notes and the
  state note. A line without `cuts`, `cutSteps`, `cutReports`, `noteChars` or `droppedCuts` is read as it is. The compaction
  line is written once the outcome is known: after core has answered when the history goes to it. `isSummarized` is true only when
  core returned messages on a non-precompute compaction (a precompute never sets it); a skip answered by core is `core-skip` and a failing core
  `fallback:core-error`, both false, with nothing hidden or cut. `no-candidates` is a history with nothing to cut or hide, handed to core
  unchanged (and summarized, as are kept-all and a failed fork that went on to core); `skip` means nothing was compacted at all (the own request with nothing to do, a compaction without messages, a manual one with nothing to fork). The
  transcript log line of a history handed to core is written after core answers and says whether it summarized or skipped; a veto names only the veto.
  A fork that was not answered still records its usage (only nothing-to-fork has none).
- `$.fs` has no append, so a write is a read of the session's last part and a write of it whole. That is safe because a session
  is one process and one writer: this module queues its writes in order in memory. There is no cross-process or cross-account
  locking. Two processes on one session id are not expected; if it happens, the last writer wins, in the ledger and in the
  totals. The engine rejects a write over 4 MiB, so a line that would take a part over 3 MiB opens the next part
  (`<sessionId>.2.jsonl`, `.3`, ...). No rotation.
- At `session.start` ledger and totals files untouched for 180 days (`RETENTION_DAYS`) are deleted, parts included: a file is statted again
  just before its removal (kept if its time changed or the engine tells no version) and removed with `ifVersion` of that stat. That guards against a
  write before the check, not against a plain write between the check and the unlink: removal is best effort, never an error. A ledger failure is one
  debug line and never changes a compaction or a recall.

### Totals

- `totals/<sessionId>.json` (`hooks/totals.ts`, filled by `hooks/usage.ts`) holds the session's running totals, so nothing is
  counted twice. It keeps raw token counts, never costs: a changed price factor needs no recount. It is read once when the
  process meets the session and written whole at the end of a main turn, at `session.end` and right after a compaction.
  An accounting failure is one debug line and never changes a turn, a compaction or a recall; a file that cannot be read is
  left as it is.
- `days` (local calendar days): `models` sums per model (`requests`, `input`, `cacheRead`, `write5m`, `write1h`, `output`),
  `misses` per cause and model (`count`, tokens written again as `write5m` and `write1h`), `recalls`, `recallChars`.
- Only the main conversation counts: a `turn.step` with `agentId` (a subagent, a fork) is skipped.
- A write is 5 minutes or 1 hour as the usage says; without that split, as the engine's `promptCache.ttl` says.
- `last`: the last main request (`tokens` read and written, `at`, `model`, `ttl`, the engine's causes field after it, and
  whether a compaction replaced the history since). It is the previous request after a resume or a mod reload; a session
  without it counts no miss.
- **Cache miss**: the request read under 70% of what the previous one had read and written and wrote at least 10% of it
  again (a shortened history, as after `/rewind`, reads less and writes next to nothing), and that was over 30000 tokens.
- **Its cause.** The engine's `promptCache.lastMissCauses` is the cause of the latest miss the engine saw and stays until the
  next one; a compaction is a drop the engine expects, so after one the field is stale or absent, never `messages_rewritten`.
  So, in this order: (a) the mod saw a compaction, its own or core's, replace the history: `messages_rewritten`; (b) the model
  differs from the previous request's: `model_changed`, also over (a); (c) more time passed than the previous cache lifetime,
  counted from the compaction's own request if one came later: `ttl_expired_5m` or `ttl_expired_1h`, also over (a); (d) the
  engine's causes, only when the field differs from what it held after the previous request, without `ttl_expired_*`, which
  (c) did not confirm; (e) `unknown`. Several causes of one miss stay one entry.
- Tokens written again: what the previous request had cached, less what was condensed and what was read, at most what was
  written. A core summary condenses no counted text, so after one the figure includes the summary itself. Miss lines are
  collected and appended to the ledger with the turn's write.
- `compactions`: a row per compaction that stood (not a precompute) and per other compaction with a fork. A standing row
  holds `sizeBefore` (absent after a replaced history, when the last request says nothing about it), `isLate` (the cache
  lifetime had passed since that request when the fork started) with `forkRead`, what the fork still read, the `first`
  request after it, the `later` ones summed per model (`requests`, and per `cold` one what it read and the lifetime it
  wrote), and the `ids` recall knows it by. Only a standing row answers a recall: a precompute can have the same ids. Its requests are counted until the next
  standing compaction or core summary. Compactions with no request between them are one row: the size before the first,
  everything both condensed, both forks, and the first one's `isLate` and `forkRead`.
- A request's **history part** is what it read and wrote of the history the compaction left, the read first; what it wrote
  beyond that is new. That history is what the `first` request after it read and wrote (at most `sizeBefore`), not the
  condensed characters / 4, which say far less than the history shrank by.
- A request is **cold** for a row when more than the cache lifetime passed since the request before it, or it is a cache
  miss of any cause, `unknown` included: it would have lost the cache without the compaction too. The one exception is the
  `messages_rewritten` miss of the first request after a compaction, which is the compaction's own. The time counts even when the request hit the cache: the automatic compactions seen here are Claude
  Code's idle ones, just before the lifetime ends, and the fork then kept alive a cache that would have died without it.
- A session without a totals file starts it from its ledger: compactions that stood or ran a fork become rows with
  their trigger and no costs, recalls go into their days. A row without `later` (an earlier version's) carries no
  dollars either, a fork that installed nothing included.

### `/ctx-stats [full] [days]`

- Default 7 days, at most 180 local calendar days; named so because the built-in `/stats` exists. It counts all sessions
  of all accounts that share the install (they share the data folder), and its first line says so. It reads the totals
  files touched in the window and, once each, the ledger files touched in it. It never opens a transcript. The output
  is display-only: it does not enter a model request. It keeps within 150 columns.
- The short form, in this order:
  - the sessions with a recorded request and what their requests cost;
  - the compactions that stood, by who started them: `manual` by hand, `own` by the agent, a row without a trigger
    unknown, any other automatic. Compactions with no request between them count as one row, under the last one's starter;
  - from the ledgers' `compaction` events, precomputes aside: those handed to Claude's own summary (`isSummarized`) and
    those that compacted nothing (not summarized and not `stands`: a skip, the own request's `kept-all` or failed fork,
    a failing core);
  - the average size before and after and what condensing and carrying the history cost three ways, both over the
    compactions with a request after them and a known cost; how many have no request after them (`later` without `first`,
    whatever the price) and how many have no cost recorded; the forks that installed nothing;
  - the times the cache went cold with the most expensive cause, and what was left out. A compaction is no cold cache,
    so `messages_rewritten` alone is not counted there.
- The three costs of a compaction (`hooks/cost.ts`), for the same requests at the same times:
  - **with the mod**: the fork and each request's history part, as paid;
  - **Claude's own compaction**: a summary call (the size before, plus 3k input and 4.5k output), a first request that
    reads 25k and writes 70k, then 95k for each later one. The numbers are
    [measured](../docs/compaction.md);
  - **none**: the size before, for each request.
  A warm request reads its history. A cold one (and the summary call when `isLate`) still reads the system prefix: what
  it really read is read, at most the 25k of a first request and the size, and only the rest is written. A larger read
  came from a cache that only the fork kept warm. What the history grew by since is the same
  in all three and is in none of them.
- `full` shows a row per compaction that stood with who started it (`auto`, `hand`, `agent`, `unknown`) and the three
  costs, and the line of those handed to core and those that compacted nothing, also when none stood. A row with no
  request after it shows `-` for the size after and the costs. The total covers the compared rows only in the three cost
  columns (`-` when none is compared and some have no request) and all that stood in the others. Then the cache
  breaks by cause (cost = writing the tokens again instead of reading them) and the days. About 60 lines whatever the
  period: the latest 15 compactions, the latest 14 days with activity and the 8 most expensive causes (the rest as
  `other`); every total covers the whole period, and a line says how many earlier rows it holds.
- Prices are dollars per million tokens at API list prices, one table in `hooks/cost.ts`. A model that is not in it has no
  price: its requests are left out of the dollars and one line says how many.

## Judging the mechanism

- The journal is the ledger: a `compaction` line says what it was made over and what it did, the `after` line what the
  first request paid, `recall` lines what had to be fetched back. It holds numbers only; what was done is in the
  transcript named by `transcriptPath`.
- `python -m ctx_report [--days N] <plugin data folder> <account folder>...`, from the repository root, reads the ledgers and the transcripts and prints Markdown: every compaction that stood with its journal fields,
  the three costs, the recalls, the reads and commands repeated in the next 40 tool calls and the API errors after it, one
  table of the journal fields of those that did not stand, the same measures for Claude's own compactions, and Claude's numbers measured again, so that a drift from `hooks/cost.ts` shows. It applies the mod's rules to the
  transcripts and takes what an `after` line recorded of a first request before its own judgement. It prints
  session ids, transcript paths and numbers, no conversation text, and writes nothing.
- What the measures cannot show: whether the condensed history kept the work on track (a repeated read or command is a
  hint, not proof), and what Claude's own compaction would have made of the same history (its numbers are medians, not a
  run). A `/rewind` shortens the history and neither the row nor the report knows it.
- Knobs: the fork prompt (`hooks/texts.ts`), `MIN_OUTPUT_CHARS` (`hooks/limits.ts`), `MAX_WINDOW_SHARE`
  (`hooks/register.ts`), and Claude Code's `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, the size from which an idle session is compacted.

## Loading and checking

`claude plugin validate` and `claude plugin test` take this folder; a session started with
`--plugin-dir <this folder> --permission-mode bypassPermissions` tries a change. An agent never runs the `claude` binary;
agents write the code and the tests and read the types. An installed copy comes from a merged commit, through the
marketplace of this repository or through the installer, never from a live checkout.
`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`; that folder is generated by the engine
and carries its own `.gitignore`, so it is not committed, and it names the tools of the plugin as the engine last loaded it: after a rename `tsc` fails on the tool names until the engine regenerates it. `hooks/base64.d.ts` declares the base64
methods of `Uint8Array` that the engine's runtime has and the TypeScript lib lacks.

## Installing

`/plugin marketplace add diverru/claude-code-ctx` and `/plugin install ctx@claude-code-ctx` install the mod for one
config folder. The installer (`../ctx_installer/`, macOS) is the other way: it installs the mod for any number of
accounts that share their plugins, and installs the organization's mod. Both name their
marketplace `claude-code-ctx`, so a machine uses one of them: the installer refuses a marketplace of that name that is
not its own folder.

The person who owns the machine runs `python -m ctx_installer [--claude PATH] <account dir>...` from the repository root
in a terminal; an agent never runs it. Each argument is the absolute config folder of one account, the value of its
`CLAUDE_CONFIG_DIR` (`$HOME/.claude` when unset); give every account that shares the install, each once. A folder may
be a symlink, and two arguments that lead to one folder are refused. The installer runs the `claude` found on `PATH`, or
the one given with `--claude`, with `CLAUDE_CONFIG_DIR` of the first account, and ends by listing the accounts.

There are three modes:

| Command | Result |
|---|---|
| no flag | a personal mod; refuses while the managed drop-in of this installer exists |
| `--managed` | the organization's mod: the built-in guard of a Team or Enterprise login then runs its `session.compact` hook. Run it again to upgrade |
| `--unmanaged` | the way back: removes the managed copy and installs the personal mod |

`--managed` and `--unmanaged` print what they write and remove, ask for confirmation on the terminal and only then call
`/usr/bin/sudo`. Keep other Claude Code sessions idle during a run: a running session writes its ledger into the data
folder that is being copied and restored, rewrites the plugin records the installer checks, and reloads managed
settings by itself. Restart open sessions afterwards. A run that stops half-way names the state it reached and the command to
run again; the second run finishes the job.

Without a flag the installer takes the current `origin/main`, checks that every account shares the `plugins` and `settings.json` of `~/.claude`, and stages
and validates a copy of this folder in the `claude-code-ctx` marketplace under `~/.local/share/claude-code-ctx-marketplace/`. It replaces an installed `ctx` (user scope, `--keep-data`),
installs `ctx@claude-code-ctx`, checks that the
installed copy equals the commit and removes the previous staging folder named by the old marketplace manifest, if this installer created it. Running it again upgrades to the current `origin/main`. An upgrade that fails before the new
plugin is installed returns the manifest to the previous version and removes the new staging folder. The `claude-code-ctx` marketplace manifest is the installer's own file: one that does not fit the shape it writes (another plugin, missing or extra keys) stops the install, and edits that fit it are overwritten.

### Managed mode

- What it writes, all `root:wheel`, folders 0755 and files 0644: `/Library/Application Support/ClaudeCodeCtx/` (the
  `claude-code-ctx` marketplace manifest and one `ctx-<version>.<suffix>/`), and
  `/Library/Application Support/ClaudeCode/managed-settings.d/50-ctx.json`, which declares that folder, enables
  `ctx@claude-code-ctx` and sets `prependPlugins` to `sec-default@builtin`, `ctx@claude-code-ctx`. It never edits
  `managed-settings.json` or another drop-in.
- Root runs only system tools with literal paths (`install`, `tar` fed from memory with the archive of the commit,
  `chown`, `chmod`, `tee`, `mv`, `rm`), never Python or a file a user can write. The copy is compared with the commit
  before the manifest names it.
- It refuses, changing nothing: a `remote-settings.json` of a given account that holds any key (Claude Code would ignore
  the file settings); `prependPlugins` in `managed-settings.json` or another drop-in, or one of them naming `ctx` or
  `claude-code-ctx` in `appendPlugins`, `enabledPlugins` or `extraKnownMarketplaces`; a `50-ctx.json` or a root folder that
  does not hold what it writes; a link, or a folder someone other than root can write, on the way to them; a left-over
  temporary file that is not a plain file of root; a record of another `claude-code-ctx` plugin (removing the marketplace would
  delete its data); plugin data that is not a folder or cannot be read.
- One run at a time, in every mode: a second one is refused by a lock on `installer.lock` in the data-copy folder.
- `--unmanaged` stages and validates the personal marketplace before it removes anything.
- Only a missing entry counts as absent: a folder on those paths that cannot be listed stops every mode.
- `--unmanaged` ends only when no `managed` record of `ctx` is left in `installed_plugins.json`.
- The first managed install places the root copy, uninstalls the personal `ctx` with `--keep-data`, removes the
  `claude-code-ctx` registration and writes the drop-in last. Keep that order: once the drop-in exists, Claude Code relabels the
  user record as managed and the uninstall no longer applies, and removing a marketplace that no settings declare deletes
  the data of its installed plugins. If a step after the uninstall fails, the personal copy is put back.
- The plugin data folder is copied to `~/.local/share/claude-code-ctx-data-copies/` before the plugin commands, compared
  after them and restored file by file; the copy stays only when a run fails. A `ctx-data.pending.*` folder there is a
  restore still due: every mode finishes it before it changes anything, and stops when there is more than one. A ledger
  file that starts with the saved bytes is kept, and one a session started anew gets the saved lines before its own.
- Any managed settings file makes the built-in guard load in every session of the Mac, whatever the account, and `ctx`
  is on for all of them.

## Rules

- No settings UI. The state is the pending hide request and the accounting of the current session, in memory, and the
  ledger and the totals in the plugin data folder.
- The kit does not stamp a plugin's own `$` call as its origin, so the tests of the own-request branch call the compaction
  handler themselves, with that origin and a stand-in of `$`; the path from the hide tool to that call is checked live.
- `hooks/register.test.ts` covers the compaction (cuts, refused replies, dropped cuts, stubs), the hide tool and the ledger of a compaction, `hooks/hide.test.ts` an account whose engine skips the hook (over stand-ins of `on` and `$`), `hooks/recall.test.ts` the recall tool and the session start, `hooks/context.test.ts` the context line, `hooks/texts.test.ts` the texts, `hooks/usage.test.ts` the accounting of turns and cache misses and `hooks/stats.test.ts` the stats command; `hooks/test-support.ts` stands for the engine's files and session id. The kit's rules for a test's stand-ins: each is registered with `on` before the test's first call on `$` (that call loads the plugins), once per event, with an answer of plain data (no functions); nothing beneath the plugins answers `ui.log` unless the test does, so `engine()` does. Keep the tests in step with the code.
- Keep the folder neutral: no local paths, no personal data.
