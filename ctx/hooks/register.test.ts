import { expect, test } from 'claude-code/testing'
import { readTail } from './pending'
import { register } from './register'
import { countChars, splitUnits } from './steps'
import { DATA_DIRECTORY, engine, SESSION_ID, startSession } from './test-support'
import { evaluateCompaction } from './cost'
import { TEXTS } from './texts'

const WINDOW = 200_000
const BIG = 'x'.repeat(5000)
const SUMMARY = { role: 'user', text: 'summary', toolUses: [] } as const

const user = (text: string) => ({ role: 'user', text, toolUses: [], handle: `h-${text}` }) as const
const call = (id: string, tool: string, input: Record<string, unknown>) => ({
  role: 'assistant',
  text: '',
  toolUses: [{ tool_use_id: id, tool, input }],
  handle: `h-call-${id}`,
}) as const
const result = (id: string, text: string) => ({
  role: 'user',
  text: '',
  toolUses: [],
  toolResults: [{ tool_use_id: id, text, isError: false }],
  handle: `h-result-${id}`,
}) as const

const done = { role: 'assistant', text: 'done', toolUses: [], handle: 'h-done' } as const

// Ends on the last tool result: the model has not read it yet.
const openHistory = (...sizes: string[]) => [
  user('start'),
  ...sizes.flatMap((text, index) => [call(`t${index + 1}`, 'Bash', { command: `cmd ${index + 1}` }), result(`t${index + 1}`, text)]),
]
const history = (...sizes: string[]) => [...openHistory(...sizes), done]

type Setup = { transcript?: string; reply?: unknown; window?: number; compactionWindow?: number; usageFails?: boolean; tokens?: number; totalTokens?: number; transcriptPath?: string; transcriptSize?: number; trigger?: 'manual' | 'auto' | 'plugin' | 'precompute'; agentId?: string; instructions?: string; messages?: readonly unknown[]; nextFails?: boolean; nextResult?: unknown; missCauses?: string[]; forkDelay?: number }

// Stands for the engine beneath the plugin and records what reached each seam.
function stand(on: any, setup: Setup) {
  const files = engine(on)
  const transcriptPath = setup.transcriptPath ?? '/t/session.jsonl'
  files.put(transcriptPath, setup.transcript ?? '')
  files.sizes.set(transcriptPath, setup.transcriptSize ?? 1024)
  const seen = {
    forks: [] as string[],
    nexts: [] as any[],
    usageArgs: [] as any[],
    ledgerWhenNext: [] as number[],
    reads: 0,
    // The rows `session.messages` answers: the hide request reads them when the session goes idle.
    sessionRows: (setup.messages ?? history(BIG, BIG)) as unknown[],
    files,
    get logs() {
      return files.logs.map(line => line.text)
    },
    get logTargets() {
      return files.logs.map(line => line.to)
    },
  }
  on('model.fork', (_: unknown, e: { prompt: string }) => {
    seen.forks.push(e.prompt)
    // A busy wait: the kit has no timers.
    for (const end = Date.now() + (setup.forkDelay ?? 0); Date.now() < end; ) continue
    if (setup.reply instanceof Error) throw setup.reply
    return { value: setup.reply }
  })
  on('session.usage', (_: unknown, e: unknown) => {
    seen.usageArgs.push(e)
    if (setup.usageFails) throw new Error('usage failed')
    const hasBreakdown = setup.compactionWindow !== undefined || setup.totalTokens !== undefined

    return {
      value: {
        context: {
          window: setup.window ?? WINDOW,
          tokens: setup.tokens,
          breakdown: hasBreakdown ? { rawMaxTokens: setup.compactionWindow, totalTokens: setup.totalTokens } : undefined,
        },
        rateLimits: [],
        promptCache: setup.missCauses === undefined ? undefined : { isWarm: true, ttl: '1h', lastMissCauses: setup.missCauses },
      },
    }
  })
  on('session.info', () => ({ value: { transcriptPath } }))
  on('session.messages', () => {
    seen.reads++

    return { value: seen.sessionRows as any }
  })
  on('session.state', (_: unknown, e: any) => ({ status: e.status }))
  on('session.load', () => ({ skip: 'test' }))
  on('session.end', () => ({ sessionId: 's' }))
  on('session.compact', (_: unknown, e: any) => {
    seen.nexts.push(e)
    seen.ledgerWhenNext.push(files.ledger().length)
    if (setup.nextFails) throw new Error('core failed')
    return setup.nextResult ?? { messages: [SUMMARY] }
  })

  return seen
}

// The session starts first, as in the engine. Start-up log lines are dropped.
async function begin($: any, on: any, setup: Setup) {
  const seen = stand(on, setup)
  const started = await startSession($, on)
  seen.files.logs.length = 0

  return { seen, started }
}

async function run($: any, on: any, setup: Setup) {
  const { seen } = await begin($, on, setup)
  const input = {
    trigger: setup.trigger ?? 'auto',
    agentId: setup.agentId,
    instructions: setup.instructions,
    messages: setup.messages ?? history(BIG, BIG),
  }
  const out = await $.session.compact(input)

  return { out, seen, input }
}

const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const answer = (text: string, usage = ZERO_USAGE) => ({ isAnswered: true, text, usage })

type Reply = { cuts?: unknown[]; hide?: unknown[]; state?: string }
const decide = ({ cuts = [], hide = [], state = 's' }: Reply, usage = ZERO_USAGE) => answer(JSON.stringify({ cuts, hide, state }), usage)
const cut = (from: number, to: number, note = 'tried it, it failed') => ({ from, to, note })
// In `history(...)` unit 1 is the user's row and unit n + 1 the step of call tn: HIDE_1 hides the output of t1.
const HIDE_1 = decide({ hide: [2] })
const KEEP = decide({})
// Hiding one of the 5000 character outputs saves this much, less the state note.
const SAVED = 4907 - TEXTS.buildState('s').length
const describeSizes = (before: readonly unknown[], charsAfter: number) => {
  const charsBefore = countChars(before as any)

  return `${charsAfter} chars of history text left, reduced by ${((100 * (charsBefore - charsAfter)) / charsBefore).toFixed(1)}%`
}
const SAVED_LINE = `condensed the history, Claude's own summary was not used: cut 0 steps and 0 reports into 0 notes and hid 1 tool outputs, saved ${SAVED} chars, ${describeSizes(history(BIG, BIG), countChars(history(BIG, BIG) as any) - SAVED)}`
const NOTHING_LINE = 'nothing to condense, the ordinary compaction runs'
// HIDE_1 frees only a twentieth of it.
const MOSTLY_KEPT = history(BIG, 'y'.repeat(95_000))
// Text only: nothing to cut or hide.
const CHAT = [user('start'), done, user('and then'), done]

const stubOf = (messages: readonly any[], id: string) =>
  messages.flatMap(message => message.toolResults ?? []).find((result: any) => result.tool_use_id === id)?.text as string

test('auto: hides the chosen outputs and returns its own messages without next', async ($, on) => {
  const { out, seen, input } = await run($, on, { reply: HIDE_1 })

  expect(seen.nexts).toHaveLength(0)
  expect(out.messages).toHaveLength(input.messages.length + 1)
  // The state note stands before the pending response.
  expect(out.messages.at(-2)).toEqual({ role: 'user', text: TEXTS.buildState('s'), toolUses: [] })
  expect(out.messages.at(-1)).toEqual(done)
  expect(stubOf(out.messages, 't1')).toBe(
    '[Output hidden at compaction: 5000 chars from Bash "cmd 1". Read it back with recall, id t1.]',
  )
  expect(stubOf(out.messages, 't2')).toBe(BIG)
  expect(seen.logs).toHaveLength(1)
  expect(seen.logs[0]).toContain('hid 1 tool outputs')
})

test('a fenced JSON reply is accepted', async ($, on) => {
  const { seen, out } = await run($, on, { reply: answer('```json\n{"cuts":[],"hide":[3],"state":"s"}\n```') })

  expect(seen.nexts).toHaveLength(0)
  expect(stubOf(out.messages, 't2')).toContain('Output hidden')
})

test('still above the window share: next gets the messages with hidden outputs', async ($, on) => {
  const { out, seen } = await run($, on, { reply: HIDE_1, window: 1000 })

  expect(out.messages).toEqual([SUMMARY])
  expect(seen.nexts).toHaveLength(1)
  expect(stubOf(seen.nexts[0].messages, 't1')).toContain('Output hidden')
})

test('an unknown window counts as above the share', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, window: 0 })

  expect(seen.nexts).toHaveLength(1)
})

test('nothing to cut or hide: next unchanged, no fork', async ($, on) => {
  const { seen, input } = await run($, on, { reply: HIDE_1, messages: CHAT })

  expect(seen.forks).toHaveLength(0)
  expect(seen.nexts[0].messages).toEqual(input.messages)
  expect(seen.logs).toEqual([NOTHING_LINE])
  expect(seen.logTargets).toEqual(['transcript'])
})

test('nothing to cut or hide on a precompute: the line goes to the debug log only', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, messages: CHAT, trigger: 'precompute' })

  expect(seen.logs).toEqual([NOTHING_LINE])
  expect(seen.logTargets).toEqual(['debug'])
})

test('the list names the units and /compact instructions reach the fork prompt', async ($, on) => {
  const { seen } = await run($, on, { reply: KEEP, trigger: 'manual', instructions: 'keep the migration plan' })

  expect(seen.forks[0]).toContain('keep the migration plan')
  expect(seen.forks[0]).toContain('1 | user | 5 chars | "start"')
  expect(seen.forks[0]).toContain('2 | step | 5019 chars | Bash "cmd 1"')
  expect(seen.forks[0]).toContain('3 | step | 5019 chars | Bash "cmd 2"')
  expect(seen.forks[0]).toContain('Think it through.')
  expect(seen.forks[0]).not.toContain('without thinking')
})

for (const [name, reply] of [
  ['garbage text', answer('sure, I would hide the first one')],
  ['wrong shape', answer('{"cuts":[],"hide":"1","state":"s"}')],
  ['not answered', { isAnswered: false, reason: 'api-error' }],
  ['nothing to fork', { isAnswered: false, reason: 'nothing-to-fork' }],
] as const) {
  test(`fork reply: ${name}: next unchanged, one log line`, async ($, on) => {
    const { seen, input } = await run($, on, { reply })

    expect(seen.nexts[0].messages).toEqual(input.messages)
    expect(seen.logs).toHaveLength(1)
  })
}

test('a reply with no cuts and nothing to hide leaves the compaction to the engine', async ($, on) => {
  const { seen, input } = await run($, on, { reply: KEEP })

  expect(seen.nexts[0].messages).toEqual(input.messages)
  expect(seen.logs).toEqual(['the model kept the whole history'])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'kept-all', cuts: 0, hidden: 0 })
})

test('hiding a step without a large output changes nothing', async ($, on) => {
  const { seen } = await run($, on, { reply: decide({ hide: [2] }), messages: history('short') })

  expect(compactionLines(seen.files)[0].outcome).toBe('kept-all')
})

test('a subagent or a fork is not touched', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, agentId: 'a1' })

  expect(seen.forks).toHaveLength(0)
  expect(seen.nexts).toHaveLength(1)
})

test('precompute takes the same path as auto', async ($, on) => {
  const { out, seen } = await run($, on, { reply: HIDE_1, trigger: 'precompute' })

  expect(seen.nexts).toHaveLength(0)
  expect(stubOf(out.messages, 't1')).toContain('Output hidden')
})

test('an exception inside leaves next unchanged', async ($, on) => {
  const { seen, input } = await run($, on, { reply: new Error('boom') })

  expect(seen.nexts[0].messages).toEqual(input.messages)
  expect(seen.logs).toHaveLength(1)
})

test('an assistant row holding the outcome of a hidden call is left whole', async ($, on) => {
  const parallel = [
    user('start'),
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Read', input: { file_path: 'a' }, text: BIG }], handle: 'h-call-t1' },
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 't2', tool: 'Read', input: { file_path: 'b' }, text: BIG }], handle: 'h-call-t2' },
    result('t1', BIG),
    result('t2', BIG),
    done,
  ]
  const { out } = await run($, on, { reply: decide({ hide: [2] }), messages: parallel })

  expect(out.messages[1]).toEqual(parallel[1])
  expect(out.messages[2]).toEqual(parallel[2])
  expect(stubOf(out.messages, 't1')).toContain('Output hidden')
  expect(stubOf(out.messages, 't2')).toContain('Output hidden')
})

test('unchanged messages keep their handle, changed ones lose it', async ($, on) => {
  const { out } = await run($, on, { reply: HIDE_1 })
  const byHandle = (handle: string) => out.messages.find((message: any) => message.handle === handle)

  expect(byHandle('h-start')).toBeDefined()
  expect(byHandle('h-call-t1')).toBeDefined()
  expect(byHandle('h-result-t2')).toBeDefined()
  expect(byHandle('h-result-t1')).toBeUndefined()
  // The rewritten result row and the state note.
  expect(out.messages.filter((message: any) => message.handle === undefined)).toHaveLength(2)
})

test('the compaction window of the breakdown counts, not the model window', async ($, on) => {
  const { out, seen } = await run($, on, { reply: HIDE_1, window: WINDOW, compactionWindow: 1000 })

  expect(out.messages).toEqual([SUMMARY])
  expect(seen.nexts).toHaveLength(1)
})

for (const [name, setup] of [
  ['no transcript file', { transcriptPath: '' }],
  ['a transcript over the scan cap', { transcriptSize: 600 * 1024 * 1024 }],
] as const) {
  test(`${name}: nothing is changed, next unchanged, one log line`, async ($, on) => {
    const { seen, input } = await run($, on, { reply: HIDE_1, ...setup })

    expect(seen.forks).toHaveLength(0)
    expect(seen.nexts[0].messages).toEqual(input.messages)
    expect(seen.logs).toHaveLength(1)
    expect(seen.logs[0]).toContain('could not be recalled')
  })
}

test('the pending response is neither offered nor touched', async ($, on) => {
  const messages = openHistory(BIG, BIG)
  const { seen, out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages })

  expect(seen.forks[0]).toContain('2 | step | 5019 chars | Bash "cmd 1"')
  expect(seen.forks[0]).not.toContain('cmd 2')
  expect(out.messages.slice(-2)).toEqual(messages.slice(3))
  expect(out.messages.at(-3).text).toBe(TEXTS.buildState('s'))
})

test('a number past the last read unit is refused: the pending step has none', async ($, on) => {
  const { seen } = await run($, on, { reply: decide({ cuts: [cut(3, 3)] }), messages: openHistory(BIG, BIG) })

  expect(compactionLines(seen.files)[0].outcome).toBe('fallback:bad-range')
})

test('the size check takes the tokens the last response read, by the share of characters the edit kept', async ($, on) => {
  // Half of the characters go: 300000 tokens become about 156000, under 80% of 200000.
  const stands = await run($, on, { reply: HIDE_1, tokens: 300_000 })

  expect(stands.seen.nexts).toHaveLength(0)
  expect(stubOf(stands.out.messages, 't1')).toContain('Output hidden')
})

test('the results the last request lacks count: 190k tokens plus pending results go to core', async ($, on) => {
  const messages = openHistory('x'.repeat(20_000), 'y'.repeat(80_000))
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 190_000, messages })

  expect(seen.nexts).toHaveLength(1)
})

test('the pending part starts at the first of several assistant rows of the last response', async ($, on) => {
  const messages = [
    ...openHistory('x'.repeat(20_000)),
    call('t2', 'Write', { file_path: 'f', content: 'w'.repeat(40_000) }),
    call('t3', 'Bash', { command: 'ls' }),
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't2', text: 'ok', isError: false }, { tool_use_id: 't3', text: 'ok', isError: false }] },
  ]
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 235_000, messages })

  expect(seen.forks[0]).not.toContain('3 | ')
  expect(seen.nexts).toHaveLength(1)
})

test('without pending results the same tokens stand', async ($, on) => {
  const messages = history('x'.repeat(20_000), 'y'.repeat(80_000))
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 190_000, messages })

  expect(seen.nexts).toHaveLength(0)
})

// The session this was measured on: 926480 tokens in a window of 1M, most of the characters condensed, thinking on top.
test('an edit that characters / 4 would leave over the limit stands by the share of characters kept', async ($, on) => {
  const messages = history('x'.repeat(400_193), 'y'.repeat(133_000))
  const { seen } = await run($, on, { reply: HIDE_1, window: 1_000_000, tokens: 926_480, messages })

  expect(seen.nexts).toHaveLength(0)
})

test('an edit that leaves just over 80% of the window goes to core', async ($, on) => {
  // 0.952 of the characters are kept: 160100 of 200000 tokens.
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 168_150, messages: MOSTLY_KEPT })

  expect(seen.nexts).toHaveLength(1)
})

test('without tokens the breakdown total is used', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, totalTokens: 180_000, messages: MOSTLY_KEPT })

  expect(seen.nexts).toHaveLength(1)
})

test('without any current figure the character estimate decides', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1 })

  expect(seen.nexts).toHaveLength(0)
  expect(seen.usageArgs[0]).toEqual({ breakdown: 'summary' })
})

test('a precompute logs to the debug log only', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, trigger: 'precompute' })

  expect(seen.logTargets).toEqual(['debug'])
})

test('an auto compaction logs to the transcript', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1 })

  expect(seen.logTargets).toEqual(['transcript'])
})

test('the log says what happened: the cleaned history stands, or core gets it', async ($, on) => {
  const stands = await run($, on, { reply: HIDE_1 })

  expect(stands.seen.logs).toEqual([SAVED_LINE])
})

test('when the history goes to core, the log notes the handover', async ($, on) => {
  const summary = { ...SUMMARY, text: 's'.repeat(40_000) }
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 180_000, messages: MOSTLY_KEPT, nextResult: { messages: [summary] } })

  // The history held 100047 characters before the edit.
  expect(seen.logs).toEqual([
    `cut 0 steps and 0 reports into 0 notes and hid 1 tool outputs (${SAVED} chars shorter), then core summarized the history: 40000 chars of history text left, reduced by 60.0%`,
  ])
})

test('when the summary of core is longer than the history was, the log says it grew', async ($, on) => {
  const summary = { ...SUMMARY, text: 's'.repeat(20_094) }
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 400_000, nextResult: { messages: [summary] } })

  // The history held 10047 characters before the edit.
  expect(seen.logs[0]).toContain('then core summarized the history: 20094 chars of history text left, increased by 100.0%')
})

test('the log measures the whole history left: kept rows, stubs, notes and the state note', async ($, on) => {
  const messages = [user('u'.repeat(1000)), call('t1', 'Bash', {}), result('t1', 'x'.repeat(9000)), call('t2', 'Bash', {}), result('t2', BIG), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2, 'n')], hide: [3] }), messages })
  // 1000 of the user, 2 of each empty input, 9000 and 5000 of the outputs and 4 of `done`.
  const before = 15_008
  const after = 1000 + TEXTS.buildNote({ id: 't1..t1', note: 'n' }).length + 2 + stubOf(out.messages, 't2').length + TEXTS.buildState('s').length + 4

  expect(countChars(out.messages)).toBe(after)
  expect(seen.logs[0]).toContain(`saved ${before - after} chars, ${after} chars of history text left, reduced by ${((100 * (before - after)) / before).toFixed(1)}%`)
})

test('the log gives no size when nothing was compacted or the history went to core unchanged', async ($, on) => {
  const { seen } = await begin($, on, { reply: KEEP })
  await $.session.compact({ trigger: 'auto', messages: history(BIG, BIG) as any })
  await $.session.compact({ trigger: 'auto', messages: CHAT as any })
  await $.session.compact({ trigger: 'manual', messages: [] })

  expect(seen.logs).toEqual(['the model kept the whole history', NOTHING_LINE])
})

test('the hidden results of a step lose their stored record and the input is not mutated', async ($, on) => {
  const results = [
    { tool_use_id: 't1', text: BIG, isError: false, result: { stdout: 'one' } },
    { tool_use_id: 't2', text: BIG, isError: false, result: { stdout: 'two' } },
  ]
  const messages = [
    user('start'),
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: { command: 'a' } }, { tool_use_id: 't2', tool: 'Bash', input: { command: 'b' } }], handle: 'h-calls' },
    { role: 'user', text: '', toolUses: [], toolResults: results, handle: 'h-results' },
    done,
  ]
  const before = structuredClone(messages)
  const { out } = await run($, on, { reply: HIDE_1, messages })
  const rewritten = out.messages[2].toolResults

  expect(rewritten[0].result).toBeUndefined()
  expect(rewritten[0].text).toContain('Output hidden')
  expect(rewritten[1].result).toBeUndefined()
  expect(rewritten[1].text).toContain('Output hidden')
  expect(messages).toEqual(before)
})

// The mod's own request: the hide tool queues it and the idle state starts it, with the rows the session holds.
async function requestHide($: any, on: any, setup: Setup, keepTexts: string[] = []) {
  const { seen } = await begin($, on, setup)

  for (const keep of keepTexts) await ($ as any).tool.call({ tool: 'mcp__ctx__hide', keep })
  if (keepTexts.length === 0) await ($ as any).tool.call({ tool: 'mcp__ctx__hide' })
  await $.session.state({ status: 'idle' })

  return { seen }
}

test("another plugin's compaction takes the normal path: a large history goes to core", async ($, on) => {
  const { out, seen } = await run($, on, { reply: HIDE_1, trigger: 'plugin', tokens: 400_000 })

  expect(out.messages).toEqual([SUMMARY])
  expect(seen.nexts).toHaveLength(1)
})

test("another plugin's compaction that hides nothing is handed to core", async ($, on) => {
  const { out, seen } = await run($, on, { reply: KEEP, trigger: 'plugin' })

  expect(out.skip).toBeUndefined()
  expect(seen.nexts).toHaveLength(1)
})

// The kit cannot stamp a plugin's own `$` call as its origin, so the own request runs the compaction handler itself,
// with that origin and a `$` made of the same stand-ins.
function ownStand(setup: Setup) {
  const stands = new Map<string, (_: unknown, e: any) => any>()
  const seen = stand((event: string, answerWith: any) => stands.set(event, answerWith), setup)
  let handler: any
  register(((event: string, matcherOrHandler: unknown, matched?: unknown) => {
    if (event === 'session.compact') handler = matched ?? matcherOrHandler

    return { catch: () => undefined }
  }) as any, {} as any)
  const call = async (event: string, input: object = {}) => stands.get(event)!(undefined, input).value
  const $ = {
    plugin: { name: 'ctx' },
    fs: {
      read: (path: string, options?: object) => call('fs.read', { path, ...options }),
      write: (path: string, text: string) => call('fs.write', { path, text }),
      stat: (path: string) => call('fs.stat', { path }),
      exists: (path: string) => call('fs.exists', { path }),
    },
    process: { hookEnv: () => call('process.hookEnv') },
    ui: { log: (text: string, options?: { to?: string }) => stands.get('ui.log')!(undefined, { text, to: options?.to ?? 'transcript' }) },
    model: { fork: (input: object) => call('model.fork', input) },
    session: { id: () => call('session.id'), info: () => call('session.info'), usage: (input: object) => call('session.usage', input) },
  }
  const next = Object.assign(
    async (e: unknown) => {
      seen.nexts.push(e)

      return { messages: [SUMMARY] }
    },
    { origin: { plugin: 'ctx' } },
  )
  const compact = () => handler($, { trigger: 'plugin', messages: setup.messages ?? history(BIG, BIG) }, next)

  return { seen, compact }
}

test('the own request hides and never calls next, even when the history is still large', async () => {
  const { seen, compact } = ownStand({ reply: HIDE_1, tokens: 400_000 })
  const out = await compact()

  expect(stubOf(out.messages, 't1')).toContain('Output hidden')
  expect(seen.nexts).toHaveLength(0)
  expect(seen.logs).toEqual([SAVED_LINE])
  expect(compactionLines(seen.files)[0]).toMatchObject({ trigger: 'own', outcome: 'stands', hidden: 1 })
})

test('the own request skips the size check: a failing usage call still hides', async () => {
  const { seen, compact } = ownStand({ reply: HIDE_1, usageFails: true })
  await compact()

  expect(seen.usageArgs).toHaveLength(0)
  expect(seen.logs).toEqual([SAVED_LINE])
})

test('the own request that changes nothing is skipped, not handed to core', async () => {
  const { seen, compact } = ownStand({ reply: KEEP })

  expect(await compact()).toEqual({ skip: 'nothing was condensed or hidden' })
  expect(seen.forks).toHaveLength(1)
  expect(seen.nexts).toHaveLength(0)
  expect(seen.logs).toEqual(['the model kept the whole history'])
})

test('the own request whose fork fails is skipped, not handed to core', async () => {
  const { seen, compact } = ownStand({ reply: { isAnswered: false, reason: 'api-error' } })

  expect(await compact()).toEqual({ skip: 'the fork gave no answer (api-error)' })
  expect(seen.nexts).toHaveLength(0)
})

test('own requests with nothing to condense are skipped and never reach core', async () => {
  const { seen, compact } = ownStand({ reply: HIDE_1, messages: CHAT })
  await compact()
  await compact()

  expect(seen.forks).toHaveLength(0)
  expect(seen.nexts).toHaveLength(0)
  expect(seen.logs).toEqual(['nothing to condense', 'nothing to condense'])
  expect(compactionLines(seen.files).map(line => line.outcome)).toEqual(['skip', 'skip'])
})

test('a request whose compaction ran the hook leaves the hide tool on', async ($, on) => {
  const { seen } = await requestHide($, on, { reply: HIDE_1 })

  const again = await ($ as any).tool.call({ tool: 'mcp__ctx__hide' })
  await $.session.state({ status: 'idle' })

  expect(again.result).toBe('Queued: the tidy-up runs when the session is idle.')
  expect(seen.forks).toHaveLength(2)
  expect(seen.logs.filter(text => text.includes('does not let'))).toEqual([])
})

test('the hide tool queues at once and compaction starts when the session goes idle, with the keep text', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })

  const answered = await ($ as any).tool.call({ tool: 'mcp__ctx__hide', keep: 'the migration plan' })

  expect(answered.result).toBe('Queued: the tidy-up runs when the session is idle.')
  expect(seen.forks).toHaveLength(0)

  await $.session.state({ status: 'busy' })
  expect(seen.forks).toHaveLength(0)

  await $.session.state({ status: 'idle' })
  expect(seen.forks).toHaveLength(1)
  expect(seen.forks[0]).toContain('Guidance on what to keep: the migration plan')

  await $.session.state({ status: 'idle' })
  expect(seen.forks).toHaveLength(1)
})

test('several hide calls before idle merge their keep texts and drop the empty ones', async ($, on) => {
  const { seen } = await requestHide($, on, { reply: HIDE_1 }, ['the plan', '', 'the schema'])

  expect(seen.forks).toHaveLength(1)
  expect(seen.forks[0]).toContain('Guidance on what to keep: the plan; the schema')
})

test('a hide call without keep gives the fork no guidance', async ($, on) => {
  const { seen } = await requestHide($, on, { reply: HIDE_1 })

  expect(seen.forks[0]).not.toContain('Guidance on what to keep')
})

test('a hide call from a subagent is refused and queues nothing', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })

  const refused = await ($ as any).tool.call({ tool: 'mcp__ctx__hide', agentId: 'a1' })
  await $.session.state({ status: 'idle' })

  expect(refused.deny).toBe('hide works in the main conversation only')
  expect(seen.forks).toHaveLength(0)
})

for (const [name, drop] of [
  ['the conversation is swapped', ($: any) => $.session.load({ id: 'other' })],
  ['the session ends', ($: any) => $.session.end({ reason: 'other', sessionId: 's', resume: { id: 's' } })],
  ['a compaction of the main thread ran', ($: any) => $.session.compact({ trigger: 'manual', messages: history(BIG, BIG) as any })],
] as const) {
  test(`a queued hide request is dropped when ${name}`, async ($, on) => {
    const { seen } = await begin($, on, { reply: HIDE_1 })

    await ($ as any).tool.call({ tool: 'mcp__ctx__hide' })
    await drop($)
    const forksBefore = seen.forks.length
    await $.session.state({ status: 'idle' })

    expect(seen.forks.length - forksBefore).toBe(0)
  })
}

test('a precompute does not drop a queued hide request', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })

  await ($ as any).tool.call({ tool: 'mcp__ctx__hide' })
  await $.session.compact({ trigger: 'precompute', messages: history(BIG, BIG) as any })
  const forksBefore = seen.forks.length
  await $.session.state({ status: 'idle' })

  expect(seen.forks.length - forksBefore).toBe(1)
})

test('a compaction that carries no messages reads the main conversation, and an empty one is skipped', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })

  const read = await $.session.compact({ trigger: 'manual' } as any)
  expect(stubOf(read.messages ?? [], 't1')).toContain('Output hidden')

  seen.sessionRows = []
  const empty = await $.session.compact({ trigger: 'manual' } as any)
  expect(empty.skip).toBe('the compaction holds no messages')
  expect(seen.nexts).toHaveLength(0)
})

// The savings ledger: one line per event, no text, never in the way of the compaction.
const compactionLines = (stand: ReturnType<typeof engine>) => stand.ledger().filter(line => line.event === 'compaction')
const FORK_USAGE = { input_tokens: 11, output_tokens: 44, cache_read_input_tokens: 22, cache_creation_input_tokens: 33 }

test('ledger: a compaction that stands writes one line with its numbers and the fork usage', async ($, on) => {
  const { seen } = await run($, on, { reply: decide({ hide: [2] }, FORK_USAGE), tokens: 100_500 })
  const lines = compactionLines(seen.files)

  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({
    event: 'compaction',
    sessionId: SESSION_ID,
    transcriptPath: '/t/session.jsonl',
    trigger: 'auto',
    outcome: 'stands',
    isSummarized: false,
    offered: 2,
    hidden: 1,
    savedChars: SAVED,
    cuts: 0,
    cutSteps: 0,
    noteChars: 0,
    droppedCuts: 0,
    contextTokens: 100_500,
    window: WINDOW,
    fork: { input: 11, cacheRead: 22, cacheWrite: 33, output: 44 },
  })
  expect(Date.parse(lines[0].timestamp)).not.toBeNaN()
  expect(Object.keys(lines[0]).sort()).toEqual(['charsAfter', 'charsBefore', 'contextTokens', 'cutReports', 'cutSteps', 'cuts', 'droppedCuts', 'event', 'fork', 'forkMilliseconds', 'hidden', 'isSummarized', 'noteChars', 'offered', 'outcome', 'proposedCuts', 'savedChars', 'sessionId', 'timestamp', 'transcriptPath', 'trigger', 'window'])
})

test('ledger: a history handed to core is recorded as core', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 400_000 })

  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'core', isSummarized: true, hidden: 1, savedChars: SAVED })
})

for (const [name, setup, outcome, offered] of [
  ['the model kept everything', { reply: KEEP }, 'kept-all', 2],
  ['nothing to cut or hide', { reply: HIDE_1, messages: CHAT }, 'no-candidates', 0],
  ['the fork gave no answer', { reply: { isAnswered: false, reason: 'api-error' } }, 'fallback:fork-api-error', 2],
  ['the reply was not JSON', { reply: answer('sure') }, 'fallback:bad-reply', 2],
  ['the fork threw', { reply: new Error('boom') }, 'fallback:error', 2],
  ['the transcript is missing', { reply: HIDE_1, transcriptPath: '' }, 'fallback:transcript', 0],
] as const) {
  test(`ledger: ${name}: outcome ${outcome}`, async ($, on) => {
    const { seen } = await run($, on, setup)
    const lines = compactionLines(seen.files)

    expect(lines).toHaveLength(1)
    // All of these went on to core, which summarized the history.
    expect(lines[0]).toMatchObject({ outcome, isSummarized: true, offered, hidden: 0, savedChars: 0 })
  })
}

for (const trigger of ['manual', 'auto', 'precompute', 'plugin'] as const) {
  test(`ledger: the ${trigger} trigger is recorded as it is`, async ($, on) => {
    const { seen } = await run($, on, { reply: HIDE_1, trigger })

    expect(compactionLines(seen.files)[0].trigger).toBe(trigger)
  })
}

test('ledger: a fork that was not answered still records what it cost, nothing-to-fork records none', async ($, on) => {
  const failed = await run($, on, { reply: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: FORK_USAGE } })

  expect(compactionLines(failed.seen.files)[0]).toMatchObject({ outcome: 'fallback:fork-api-error', fork: { input: 11, cacheRead: 22, cacheWrite: 33, output: 44 } })
})

const NOTHING_TO_FORK = { isAnswered: false, reason: 'nothing-to-fork' }

test('a manual /compact with nothing to fork compacts nothing and says what to do', async ($, on) => {
  const { out, seen } = await run($, on, { reply: NOTHING_TO_FORK, trigger: 'manual' })

  expect(out).toEqual({ skip: 'Nothing was compacted: this session has sent no request yet. Send any message first, then run /compact again.' })
  expect(seen.nexts).toHaveLength(0)
  expect(seen.logs).toEqual([])
  expect(compactionLines(seen.files)[0]).toMatchObject({ trigger: 'manual', outcome: 'skip', isSummarized: false, hidden: 0, savedChars: 0, offered: 2 })
})

for (const [name, setup, outcome] of [
  ['an auto compaction with nothing to fork', { reply: NOTHING_TO_FORK, trigger: 'auto' }, 'fallback:fork-nothing-to-fork'],
  ['a manual compaction with another fork failure', { reply: { isAnswered: false, reason: 'api-error' }, trigger: 'manual' }, 'fallback:fork-api-error'],
] as const) {
  test(`${name} still goes to core`, async ($, on) => {
    const { seen, input } = await run($, on, setup)

    expect(seen.nexts[0].messages).toEqual(input.messages)
    expect(compactionLines(seen.files)[0].outcome).toBe(outcome)
  })
}

test('ledger: nothing-to-fork has no usage to record', async ($, on) => {
  const { seen } = await run($, on, { reply: { isAnswered: false, reason: 'nothing-to-fork' } })

  expect(compactionLines(seen.files)[0].fork).toBeUndefined()
})

test('ledger: the line of a history handed to core is written after core has answered', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, tokens: 400_000 })

  expect(seen.ledgerWhenNext).toEqual([0])
  expect(compactionLines(seen.files)).toHaveLength(1)
})

test('ledger: a precompute that goes through core is recorded as core but never as summarized', async ($, on) => {
  const { seen } = await run($, on, { reply: HIDE_1, trigger: 'precompute', tokens: 400_000 })

  expect(seen.nexts).toHaveLength(1)
  expect(compactionLines(seen.files)).toHaveLength(1)
  expect(compactionLines(seen.files)[0]).toMatchObject({ trigger: 'precompute', outcome: 'core', isSummarized: false })
})

test('ledger: core that answers with a skip is recorded as core-skip, not summarized, with no hiding and the fork usage kept', async ($, on) => {
  const { out, seen } = await run($, on, { reply: decide({ hide: [2] }, FORK_USAGE), tokens: 400_000, nextResult: { skip: 'blocked by a hook' } })

  expect(out).toEqual({ skip: 'blocked by a hook' })
  expect(seen.logs).toEqual(['core skipped the compaction: blocked by a hook'])
  expect(compactionLines(seen.files)).toHaveLength(1)
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'core-skip', isSummarized: false, hidden: 0, savedChars: 0, offered: 2, fork: { input: 11, cacheRead: 22, cacheWrite: 33, output: 44 } })
})

test('ledger: core that fails is recorded as fallback:core-error, with no log line about a summary', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1, tokens: 400_000, nextFails: true })
  await $.session.compact({ trigger: 'auto', messages: history(BIG, BIG) as any }).catch(() => undefined)

  expect(seen.logs.filter(text => text.includes('core'))).toEqual([])

  expect(compactionLines(seen.files).map(line => [line.outcome, line.hidden])).toEqual([['fallback:core-error', 0]])
  expect(compactionLines(seen.files)[0].isSummarized).toBe(false)
})

test('ledger: a subagent compaction writes nothing, a compaction without messages writes a skip', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1, messages: [] })
  await $.session.compact({ trigger: 'manual', agentId: 'a1', messages: history(BIG, BIG) as any })

  expect(seen.files.ledger()).toHaveLength(0)

  await $.session.compact({ trigger: 'manual' } as any)

  expect(compactionLines(seen.files)).toHaveLength(1)
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'skip', isSummarized: false, trigger: 'manual', offered: 0 })
})

test('ledger: lines pile up, one per event, in order', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })
  await $.session.compact({ trigger: 'manual', messages: history(BIG, BIG) as any })
  await ($ as any).tool.call({ tool: 'mcp__ctx__hide' })
  await $.session.compact({ trigger: 'auto', messages: history(BIG, BIG) as any })

  expect(seen.files.ledger().map(line => [line.event, line.trigger])).toEqual([
    ['compaction', 'manual'],
    ['hide', undefined],
    ['compaction', 'auto'],
  ])
  expect(seen.files.ledger()[1]).toMatchObject({ event: 'hide', sessionId: SESSION_ID })
})

test('ledger: a ledger that cannot be written leaves the compaction as it was, with one debug line', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })
  seen.files.failWrites = true
  const out = await $.session.compact({ trigger: 'auto', messages: history(BIG, BIG) as any })

  expect(stubOf(out.messages ?? [], 't1')).toContain('Output hidden')
  expect(seen.logs).toContain(SAVED_LINE)
  expect(seen.logs.filter(text => text.startsWith('the ledger line was not written'))).toHaveLength(1)
  expect(seen.logTargets[seen.logs.findIndex(text => text.startsWith('the ledger line was not written'))]).toBe('debug')
})

test('ledger: a plugin data folder that is not set leaves the compaction as it was', async ($, on) => {
  const { seen } = await begin($, on, { reply: HIDE_1 })
  seen.files.hookEnv = {}
  const out = await $.session.compact({ trigger: 'auto', messages: history(BIG, BIG) as any })

  expect(stubOf(out.messages ?? [], 't1')).toContain('Output hidden')
})

// Cuts: the model replaces finished stretches of its work by its own notes.
const BODY = 'a'.repeat(3000)
const step = (id: string) => [call(id, 'Bash', { command: `cmd ${id}` }), result(id, BODY)]
const say = (text: string) => ({ role: 'assistant', text, toolUses: [], handle: `h-${text}` }) as const
const noteRow = (first: string, last: string, note = 'an earlier attempt') =>
  ({ role: 'user', text: TEXTS.buildNote({ id: `${first}..${last}`, note }), toolUses: [], handle: `h-note-${first}` }) as const
const stateRow = (state: string) => ({ role: 'user', text: TEXTS.buildState(state), toolUses: [], handle: `h-state-${state}` }) as const
const built = (text: string) => ({ role: 'user', text, toolUses: [] })
const noteOf = (id: string, note = 'tried it, it failed') => built(TEXTS.buildNote({ id, note }))
const STATE = built(TEXTS.buildState('s'))

test('cuts: a dead end is replaced by a note, the user words inside the range stay where they are', async ($, on) => {
  const messages = [user('start'), ...step('t1'), user('no, try the other way'), ...step('t2'), ...step('t3'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 4)] }), messages })
  const expected = [messages[0], noteOf('t1..t2'), messages[3], messages[6], messages[7], STATE, done]
  const saved = countChars(messages as any) - countChars(expected as any)

  expect(seen.forks[0]).toContain('3 | user | 21 chars | "no, try the other way"')
  expect(out.messages).toEqual(expected)
  expect(seen.logs).toEqual([`condensed the history, Claude's own summary was not used: cut 2 steps and 0 reports into 1 notes and hid 0 tool outputs, saved ${saved} chars, ${describeSizes(messages, countChars(expected as any))}`])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts: 1, cutSteps: 2, noteChars: noteOf('t1..t2').text.length, hidden: 0, savedChars: saved })
  expect(JSON.stringify(seen.files.ledger())).not.toContain('tried it')
})

test('cuts: parallel calls are one step and leave with all their results', async ($, on) => {
  const messages = [user('start'), call('t1', 'Read', { file_path: 'a' }), call('t2', 'Read', { file_path: 'b' }), result('t2', BODY), result('t1', BODY), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages })

  expect(seen.forks[0]).toContain('2 | step | 6034 chars | Read "a"; Read "b"')
  expect(out.messages).toEqual([messages[0], noteOf('t1..t2'), STATE, done])
})

test('cuts: edge steps without a tool call are trimmed off the range and stay', async ($, on) => {
  const messages = [user('start'), say('thinking aloud'), user('go on'), ...step('t1'), say('that was that'), user('next'), ...step('t2'), done]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 5)] }), messages })

  expect(out.messages).toEqual([messages[0], messages[1], messages[2], noteOf('t1..t1'), messages[5], messages[6], messages[7], messages[8], STATE, done])
})

test('cuts: several cuts given out of order put each note in its place and the ledger sums them', async ($, on) => {
  const messages = [user('start'), ...step('t1'), user('one'), ...step('t2'), ...step('t3'), user('two'), ...step('t4'), done]
  const cuts = [cut(7, 7, 'third'), cut(2, 2, 'first'), cut(4, 5, 'second')]
  const { out, seen } = await run($, on, { reply: decide({ cuts }), messages })
  const notes = [noteOf('t1..t1', 'first'), noteOf('t2..t3', 'second'), noteOf('t4..t4', 'third')]
  const expected = [messages[0], notes[0], messages[3], notes[1], messages[8], notes[2], STATE, done]

  expect(out.messages).toEqual(expected)
  expect(compactionLines(seen.files)[0]).toMatchObject({
    outcome: 'stands',
    cuts: 3,
    cutSteps: 4,
    droppedCuts: 0,
    noteChars: notes.reduce((sum, note) => sum + note.text.length, 0),
    savedChars: countChars(messages as any) - countChars(expected as any),
  })
})

test('cuts: an earlier note folds into the new one, and the new id spans both', async ($, on) => {
  const messages = [user('start'), noteRow('t1', 't2'), user('go on'), ...step('t3'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 4)] }), messages })

  expect(seen.forks[0]).toContain('2 | note | ')
  expect(seen.forks[0]).toContain('"an earlier attempt"')
  expect(out.messages).toEqual([messages[0], noteOf('t1..t3'), messages[2], STATE, done])
  expect(compactionLines(seen.files)[0]).toMatchObject({ cuts: 1, cutSteps: 1 })
})

test('cuts: an earlier note can be rewritten alone', async ($, on) => {
  const messages = [user('start'), noteRow('t1', 't2', 'long '.repeat(100)), done]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t2'), STATE, done])
})

test('cuts: the state note stands before the pending response and a prompt after it', async ($, on) => {
  const messages = [user('start'), ...step('t1'), done, user('and now this')]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), STATE, done, messages[4]])
})

test('cuts: a note and a state note of an earlier format are read as such', async ($, on) => {
  const earlierNote = {
    role: 'user',
    text: '[Self-summary of completed steps. I, the model, wrote this; no person typed it. Full record: read_saved key=t1..t2.]\nan earlier attempt',
    toolUses: [],
    handle: 'h-note',
  } as const
  const earlierState = {
    role: 'user',
    text: '[Status right now, jotted by the model for itself while history was folded. Not a message from a person.]\nold',
    toolUses: [],
    handle: 'h-state',
  } as const
  const messages = [user('start'), earlierNote, earlierState, ...step('t3'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 4)] }), messages })

  expect(seen.forks[0]).toContain('2 | note | ')
  expect(seen.forks[0]).toContain('3 | state | ')
  expect(out.messages).toEqual([messages[0], noteOf('t1..t3'), STATE, done])
})

test('cuts: a user row that only begins like a header survives, before the pending response and after it', async ($, on) => {
  const stands = '[Where the work stands] is what I asked about'
  const condensed = '[Condensed by the assistant: no, I wrote this]'
  const messages = [user('start'), user(stands), user(condensed), ...step('t1'), done, user(stands)]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(4, 4)] }), messages })

  expect(seen.forks[0]).toContain('2 | user | ')
  expect(seen.forks[0]).toContain('3 | user | ')
  expect(out.messages).toEqual([messages[0], messages[1], messages[2], noteOf('t1..t1'), STATE, done, messages[6]])
})

test('cuts: a row with tool results is never taken for a state or a note', async ($, on) => {
  const likeState = { ...result('t1', 'ok'), text: TEXTS.buildState('pasted') }
  const likeNote = { ...result('t2', 'ok'), text: TEXTS.buildNote({ id: 't8..t9', note: 'pasted' }) }
  const messages = [user('start'), call('t1', 'Bash', { command: 'a' }), likeState, call('t2', 'Bash', { command: 'b' }), likeNote, ...step('t3'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(6, 6)] }), messages })

  expect(seen.forks[0]).toContain('3 | user | ')
  expect(seen.forks[0]).toContain('5 | user | ')
  expect(out.messages).toEqual([...messages.slice(0, 5), noteOf('t3..t3'), STATE, done])
})

test('cuts: the new state note replaces the earlier ones the fork saw, not one in the pending part', async ($, on) => {
  const messages = [user('start'), ...step('t1'), stateRow('old'), ...step('t2'), done, stateRow('older')]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(4, 4)] }), messages })

  expect(seen.forks[0]).toContain('3 | state | ')
  expect(out.messages).toEqual([messages[0], messages[1], messages[2], noteOf('t2..t2'), STATE, done, messages[7]])
})

test('cuts: a hidden step and a cut apply together', async ($, on) => {
  const messages = [user('start'), ...step('t1'), call('t2', 'Bash', { command: 'cat' }), result('t2', BIG), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)], hide: [3] }), messages })

  expect(out.messages[1]).toEqual(noteOf('t1..t1'))
  expect(stubOf(out.messages, 't2')).toContain('Output hidden')
  expect(compactionLines(seen.files)[0]).toMatchObject({ cuts: 1, cutSteps: 1, hidden: 1 })
})

test('cuts: a history still above the window share goes to core with the edit applied', async ($, on) => {
  const long = say('y'.repeat(95_000))
  const messages = [user('start'), ...step('t1'), long]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, tokens: 400_000 })

  expect(out.messages).toEqual([SUMMARY])
  expect(seen.nexts[0].messages).toEqual([messages[0], noteOf('t1..t1'), STATE, long])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'core', cuts: 1, cutSteps: 1 })
})

// The history of the faulty replies: units 1 user, 2 and 3 steps, 4 a reply without a call, 5 user.
const CHECKED = [user('start'), ...step('t1'), ...step('t2'), say('so far so good'), user('go on'), done]
const raw = (value: unknown) => answer(JSON.stringify(value))

// A reply whose structure cannot be trusted: nothing of it applies, its good cut included.
for (const [name, reply, code] of [
  ['no cuts key', raw({ hide: [], state: 's' }), 'bad-reply'],
  ['no hide key', raw({ cuts: [], state: 's' }), 'bad-reply'],
  ['no state key', raw({ cuts: [], hide: [] }), 'bad-reply'],
  ['a cut without a note', raw({ cuts: [{ from: 2, to: 2 }], hide: [], state: 's' }), 'bad-reply'],
  ['a bound that is no integer', decide({ cuts: [cut(1.5, 2)] }), 'bad-reply'],
  ['a number to hide that is no integer', decide({ hide: ['2'] }), 'bad-reply'],
  ['the object inside an array', raw([{ cuts: [cut(2, 2)], hide: [], state: 's' }]), 'bad-reply'],
  ['a cut from below 1', decide({ cuts: [cut(0, 2)] }), 'bad-range'],
  ['a cut past the last unit', decide({ cuts: [cut(2, 2), cut(3, 6)] }), 'bad-range'],
  ['from after to', decide({ cuts: [cut(3, 2)] }), 'bad-range'],
  ['a number to hide past the last unit', decide({ cuts: [cut(2, 2)], hide: [99] }), 'bad-range'],
  ['overlapping cuts', decide({ cuts: [cut(3, 4), cut(2, 3)] }), 'overlap'],
] as const) {
  test(`refused reply: ${name}: ${code}, the history goes to core as it was`, async ($, on) => {
    const { seen, input } = await run($, on, { reply, messages: CHECKED })

    expect(seen.nexts[0].messages).toEqual(input.messages)
    expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: `fallback:${code}`, cuts: 0, droppedCuts: 0, savedChars: 0 })
    expect(seen.logs).toHaveLength(1)
  })
}

test('a reply object inside a sentence is accepted', async ($, on) => {
  const reply = answer(`Here it is: ${JSON.stringify({ cuts: [cut(2, 2)], hide: [], state: 's' })} Done.`)
  const { seen } = await run($, on, { reply, messages: CHECKED })

  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts: 1 })
})

const OPEN_STEPS = [
  ['a call without its result', [user('start'), call('t1', 'Bash', { command: 'sleep' }), user('stop'), ...step('t2'), done]],
  ['a result that shares its row with user words', [user('start'), call('t1', 'Bash', { command: 'sleep' }), { ...result('t1', 'ok'), text: 'stop' }, ...step('t2'), done]],
] as const

for (const [name, reply, messages] of [
  ['an empty note', decide({ cuts: [cut(2, 2, ' \n ')] }), CHECKED],
  ['a cut of user units alone', decide({ cuts: [cut(5, 5)] }), CHECKED],
  ['a cut of steps without a call', decide({ cuts: [cut(4, 4)] }), CHECKED],
  ['a note no shorter than its steps', decide({ cuts: [cut(2, 2, 'n'.repeat(3000))] }), CHECKED],
  ...OPEN_STEPS.map(([name, messages]) => [name, decide({ cuts: [cut(2, 2)] }), messages] as const),
] as const) {
  test(`dropped cut: ${name}: with nothing else to apply the history goes to core`, async ($, on) => {
    const { seen, input } = await run($, on, { reply, messages })

    expect(seen.nexts[0].messages).toEqual(input.messages)
    expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'fallback:no-valid-cut', cuts: 0, droppedCuts: 1, savedChars: 0 })
    expect(seen.logs).toEqual(['compaction left to the engine: none of the 1 proposed cuts could be applied'])
  })
}

for (const [name, messages] of OPEN_STEPS) {
  test(`dropped cut: a step with ${name} is listed as fixed`, async ($, on) => {
    const { seen } = await run($, on, { reply: KEEP, messages })

    expect(seen.forks[0]).toContain('2 | fixed step | ')
  })
}

test('dropped cut: the other cuts apply, and the ledger and the log count the dropped ones', async ($, on) => {
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2), cut(5, 5)] }), messages: CHECKED })

  expect(out.messages).toEqual([CHECKED[0], noteOf('t1..t1'), ...CHECKED.slice(3, -1), STATE, done])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts: 1, cutSteps: 1, droppedCuts: 1 })
  expect(seen.logs[0]).toContain('cut 1 steps and 0 reports into 1 notes and hid 0 tool outputs, dropped 1 cuts, saved ')
})

// Units 1 user, 2 a step with a large output, 3 a small step, 4 user.
const LARGE = [user('start'), call('t1', 'Bash', { command: 'cat' }), result('t1', BIG), ...step('t2'), user('go on'), done]

test('a number to hide that is not a step is ignored, the rest applies', async ($, on) => {
  const { out, seen } = await run($, on, { reply: decide({ hide: [1, 2, 4] }), messages: LARGE })

  expect(stubOf(out.messages, 't1')).toContain('Output hidden')
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', hidden: 1, droppedCuts: 0 })
})

test('a number to hide inside an applied cut is ignored: the cut takes the step', async ($, on) => {
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)], hide: [2] }), messages: LARGE })

  expect(out.messages).toEqual([LARGE[0], noteOf('t1..t1'), ...LARGE.slice(3, -1), STATE, done])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts: 1, hidden: 0 })
})

test('a number to hide inside a dropped cut still counts', async ($, on) => {
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 3, '')], hide: [2] }), messages: LARGE })

  expect(stubOf(out.messages, 't1')).toContain('Output hidden')
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts: 0, hidden: 1, droppedCuts: 1 })
})

test('an empty state: the edit applies, no state note is added and the earlier one stays', async ($, on) => {
  const messages = [user('start'), ...step('t1'), stateRow('old'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)], state: ' \n ' }), messages })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), messages[3], done])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts: 1 })
})

// One streamed response writes results between its assistant rows; only the transcript says which rows are one reply.
const replyRow = (replyId: string, callId: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', isSidechain: false, uuid: `u-${callId}`, message: { id: replyId, role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: {} }] }, ...extra })
const noise = [replyRow('m9', 'side', { isSidechain: true }), JSON.stringify({ type: 'progress', data: { message: { type: 'assistant' } } })]
const transcriptOf = (...rows: string[]) => [replyRow('m1', 't0'), ...rows, ...noise].join('\n')
const ask = (id: string) => call(id, 'Bash', { command: `cmd ${id}` })

const [a1, a2, a3] = [ask('t1'), ask('t2'), ask('t3')]
const [r1, r2, r3] = [result('t1', 'one'), result('t2', 'two'), result('t3', 'three')]
const CROSSED = [a1, a2, r1, a3, r2, r3]
const ALTERNATING = [a1, r1, a2, r2]
const EARLIER = [user('start'), ...step('t0')]

for (const [name, pending, transcript] of [
  ['crossed results, the transcript holds the reply', CROSSED, transcriptOf(replyRow('m2', 't1'), replyRow('m2', 't2'), replyRow('m2', 't3'))],
  ['crossed results, the transcript lags by a call', CROSSED, transcriptOf(replyRow('m2', 't1'), replyRow('m2', 't2'))],
  ['crossed results, the transcript holds none of the reply', CROSSED, ''],
  ['alternating results, the transcript holds the reply', ALTERNATING, transcriptOf(replyRow('m2', 't1'), replyRow('m2', 't2'))],
  ['alternating results, the transcript lags by a call', ALTERNATING, transcriptOf(replyRow('m2', 't1'))],
] as const) {
  test(`pending: ${name}: the whole response is neither offered nor split`, async ($, on) => {
    const messages = [...EARLIER, ...pending]
    const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript })

    expect(seen.forks[0]).toContain('2 | step | ')
    expect(seen.forks[0]).not.toContain('cmd t1')
    expect(out.messages).toEqual([messages[0], noteOf('t0..t0'), STATE, ...pending])
  })
}

test('pending: a reply row whose input holds fields like another row is still read', async ($, on) => {
  const odd = { type: 'tool_use', id: 't1', name: 'Bash', input: { type: 'progress', isSidechain: true } }
  const transcript = transcriptOf(JSON.stringify({ type: 'assistant', isSidechain: false, uuid: 'u-t1', message: { id: 'm2', content: [odd] } }))
  const messages = [...EARLIER, ...ALTERNATING]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript })

  expect(out.messages).toEqual([messages[0], noteOf('t0..t0'), STATE, ...ALTERNATING])
})

test('pending: a transcript over the tail is read only at its end and still gives the reply', async () => {
  const filler = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't0', content: 'x'.repeat(33 * 2 ** 20) }] } })
  const bytes = new TextEncoder().encode([filler, replyRow('m2', 't1'), replyRow('m2', 't2')].join('\n'))
  const offsets: number[] = []
  const read = async (_: string, { offset, length }: { offset: number; length: number }) => {
    offsets.push(offset)

    return { base64: bytes.subarray(offset, offset + length).toBase64() }
  }

  const { lastCalls: calls } = await readTail({ fs: { read } } as any, { path: '/transcript', size: bytes.length })

  const start = bytes.length - 32 * 2 ** 20
  expect(offsets).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(chunk => start + chunk * 4 * 2 ** 20))
  expect([...calls].sort()).toEqual(['t1', 't2'])
})

test('pending: the size check counts from the same start', async ($, on) => {
  const messages = [...EARLIER, a1, result('t1', 'y'.repeat(80_000)), a2, r2]
  const transcript = transcriptOf(replyRow('m2', 't1'), replyRow('m2', 't2'))
  const { seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript, tokens: 160_000 })

  expect(seen.nexts).toHaveLength(1)
})

// No plain user row may stand between a call and its result, and every call keeps its result.
function findPartedCall(messages: readonly any[]): string | undefined {
  const open = new Set<string>()
  for (const message of messages) {
    if (message.role === 'user' && (message.toolResults?.length ?? 0) === 0 && open.size > 0) return [...open][0]
    for (const use of message.toolUses) open.add(use.tool_use_id)
    for (const each of message.toolResults ?? []) open.delete(each.tool_use_id)
  }

  return [...open][0]
}

const BIG_RESULT = (id: string) => result(id, BIG)
// An earlier response whose second result comes after a later step of the same response.
const LATE = [ask('t1'), ask('t2'), BIG_RESULT('t1'), ask('t3'), BIG_RESULT('t3'), ask('t4'), BIG_RESULT('t2'), BIG_RESULT('t4')]
// Each history with the steps its fork is offered: a cut of a closed one stands, a cut of a fixed one is dropped.
const LAST_STEP = [user('next'), ask('t5'), BIG_RESULT('t5'), done]
const HISTORIES = [
  ['crossed', [user('start'), ask('t1'), ask('t2'), BIG_RESULT('t1'), ask('t3'), BIG_RESULT('t2'), BIG_RESULT('t3'), ...LAST_STEP], [[2, 'fixed step'], [3, 'fixed step'], [5, 'step']]],
  ['late result', [user('start'), ...LATE, ...LAST_STEP], [[2, 'fixed step'], [3, 'fixed step'], [4, 'fixed step'], [6, 'step']]],
  ['alternating', [user('start'), ask('t1'), BIG_RESULT('t1'), ask('t2'), BIG_RESULT('t2'), ...LAST_STEP], [[2, 'step'], [3, 'step'], [5, 'step']]],
] as const

for (const [name, messages, steps] of HISTORIES) {
  for (const [number, kind] of steps) {
    test(`pairing: ${name}: after a cut of unit ${number} and hiding the other steps, every call keeps its result beside it`, async ($, on) => {
      const others = steps.map(([other]) => other).filter(other => other !== number)
      const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(number, number)], hide: others }), messages })
      const offered = [...(seen.forks[0] ?? '').matchAll(/^(\d+) \| (step|fixed step) \|/gm)].map(row => [Number(row[1]), row[2]])
      const notes = (out.messages ?? []).filter((message: { text: string }) => TEXTS.notePattern.test(message.text))
      const cuts = kind === 'step' ? 1 : 0

      expect(offered).toEqual(steps.map(step => [...step]))
      expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'stands', cuts, droppedCuts: 1 - cuts })
      expect(notes).toHaveLength(cuts)
      expect(findPartedCall(out.messages ?? [])).toBeUndefined()
    })
  }
}

test('pairing: steps of an earlier response with crossed results are fixed, and a cut of them is dropped', async ($, on) => {
  const messages = [user('start'), ask('t1'), ask('t2'), BIG_RESULT('t1'), ask('t3'), BIG_RESULT('t2'), BIG_RESULT('t3'), done]
  const { seen } = await run($, on, { reply: decide({ cuts: [cut(2, 3)] }), messages })

  expect(seen.forks[0]).toContain('2 | fixed step | ')
  expect(seen.forks[0]).toContain('3 | fixed step | ')
  expect(compactionLines(seen.files)[0].outcome).toBe('fallback:no-valid-cut')
})

test('pairing: a closed step between a call and its late result is fixed too', async ($, on) => {
  const { seen } = await run($, on, { reply: decide({ cuts: [cut(3, 3)] }), messages: [user('start'), ...LATE, done] })

  expect(seen.forks[0]).toContain('3 | fixed step | ')
  expect(compactionLines(seen.files)[0].outcome).toBe('fallback:no-valid-cut')
})

// Replacing 3000 characters of work by a note and a state note of 4000 saves nothing.
const BLOATED = decide({ cuts: [cut(2, 2)], state: 's'.repeat(4000) })
const NO_SAVING = 'the edit would not make the history shorter'

test('an edit that does not shorten the history does not stand: core gets it unchanged', async ($, on) => {
  const messages = [user('start'), ...step('t1'), done]
  const { seen, input } = await run($, on, { reply: BLOATED, messages })

  expect(seen.nexts[0].messages).toEqual(input.messages)
  expect(seen.logs).toEqual([`compaction left to the engine: ${NO_SAVING}`])
  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'fallback:no-saving', cuts: 0, savedChars: 0 })
})

test('the own request whose edit saves nothing is skipped with a log line', async () => {
  const { seen, compact } = ownStand({ reply: BLOATED, messages: [user('start'), ...step('t1'), done] })

  expect(await compact()).toEqual({ skip: NO_SAVING })
  expect(seen.nexts).toHaveLength(0)
  expect(seen.logs).toEqual([NO_SAVING])
  expect(compactionLines(seen.files)[0].outcome).toBe('fallback:no-saving')
})

// Turns around real compactions: each step takes the next request of `counts`, written to an hour-long cache. The causes
// of `setup.missCauses` are what the engine's field holds throughout; absent, as after a compaction it usually is.
async function accounted($: any, on: any, sessionId: string, counts: [read: number, write: number, model?: string][], setup: Setup) {
  const usages = counts.map(([read, write, model = 'claude-opus-5-5']) => ({
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    ephemeral_5m_input_tokens: 0,
    ephemeral_1h_input_tokens: write,
    model,
  }))
  on('turn.step', async function* (_: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: usages.shift()! }
  })
  on('turn.complete', () => ({ text: '' }))
  const { seen } = await begin($, on, { tokens: 100_000, ...setup })
  seen.files.sessionId = sessionId
  const step = async () => {
    for await (const _chunk of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1 })) void _chunk
    await $.turn.complete({ turnId: 't', answer: '', durationMs: 1, isAborted: false, reason: 'answer' })
  }
  const compact = (messages = setup.messages ?? history(BIG, BIG)) => $.session.compact({ trigger: 'manual', messages })
  const totals = () => JSON.parse(seen.files.files.get(`${DATA_DIRECTORY}/totals/${sessionId}.json`)!)

  return { seen, step, compact, totals }
}

// Hiding this output saves 400000 characters, 100000 tokens.
const HUGE_HISTORY = history('x'.repeat(400_193), BIG)
const SCENARIO_FORK = { input_tokens: 1000, output_tokens: 3000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 2000 }
const messagesRewritten = (totals: any) => Object.values(totals.days).flatMap((day: any) => day.misses).map((miss: any) => [miss.cause, miss.count, miss.write1h])

test('totals: a compaction that stands gets a row with the size before and what the first request paid', async ($, on) => {
  const { step, compact, totals } = await accounted($, on, 'totals-row', [[90_000, 10_000], [30_000, 25_000]], { reply: { ...HIDE_1, usage: FORK_USAGE } })

  await step()
  await compact()
  await step()

  expect(totals().compactions).toHaveLength(1)
  expect(totals().compactions[0]).toMatchObject({
    isStanding: true,
    isClosed: false,
    trigger: 'manual',
    hidden: 1,
    fork: { input: FORK_USAGE.input_tokens, cacheRead: FORK_USAGE.cache_read_input_tokens, cacheWrite: FORK_USAGE.cache_creation_input_tokens, output: FORK_USAGE.output_tokens },
    forkModel: 'claude-opus-5-5',
    forkTtl: '1h',
    sizeBefore: 100_000,
    first: { model: 'claude-opus-5-5', ttl: '1h', isCold: false, size: 55_000, read: 30_000, write5m: 0, write1h: 25_000 },
    later: {},
    ids: ['t1'],
  })
})

test('totals: an old cause in the engine does not turn a rewrite into a pause', async ($, on) => {
  const setup = { reply: { ...HIDE_1, usage: SCENARIO_FORK }, messages: HUGE_HISTORY, missCauses: ['ttl_expired_1h'] }
  const { step, compact, totals } = await accounted($, on, 'totals-stale', [[180_000, 20_000], [20_000, 82_000]], setup)

  await step()
  await compact()
  await step()

  const [row] = totals().compactions
  // The first request carried 102000: that is what the compaction left, whatever the characters said it removed.
  expect(row).toMatchObject({ savedChars: 400_000, sizeBefore: 200_000, first: { isCold: false, size: 102_000, read: 20_000, write1h: 82_000 } })
  // Mod: the fork 0.12, 20000 read and 82000 written. Claude's own: the summary call 0.142, 25000 read, 70000 written.
  expect(evaluateCompaction(row)).toEqual({ costs: { mod: 0.78, claude: 0.707, none: 0.04 } })
  expect(messagesRewritten(totals())).toEqual([['messages_rewritten', 1, 80_000]])
})

test('totals: the next compaction ends the row of the one before', async ($, on) => {
  const counts: [number, number][] = [[180_000, 20_000], [20_000, 82_000], [102_000, 101_000], [20_000, 84_000]]
  const { step, compact, totals } = await accounted($, on, 'totals-twice', counts, { reply: { ...HIDE_1, usage: SCENARIO_FORK }, messages: HUGE_HISTORY })

  await step()
  await compact()
  await step()
  await step()
  await compact()
  await step()

  const [first, second] = totals().compactions
  // What the history grew by since is not in the row: 102000 of the 203000 the third request read and wrote.
  expect(first).toMatchObject({ isClosed: true, later: { 'claude-opus-5-5': { requests: 1, cold: [], read: 102_000, write1h: 0 } } })
  expect(second).toMatchObject({ isClosed: false, sizeBefore: 203_000, first: { size: 104_000, read: 20_000, write1h: 84_000 }, later: {} })
  expect(evaluateCompaction(first)).toEqual({ costs: { mod: 0.8004, claude: 0.726, none: 0.08 } })
  expect(messagesRewritten(totals())).toEqual([['messages_rewritten', 2, 163_000]])
})

test('totals: whether the cache had expired is judged when the fork starts, not when it is done', async ($, on) => {
  const { seen, compact, totals } = await accounted($, on, 'totals-fork-start', [], { reply: HIDE_1, forkDelay: 400 })
  // A fifth of a second short of the five minutes when the fork starts, past them when it answers.
  const last = { tokens: 300_000, at: Date.now() - 299_800, model: 'claude-opus-5-6', ttl: '5m', causes: [] }
  seen.files.put(`${DATA_DIRECTORY}/totals/totals-fork-start.json`, JSON.stringify({ sessionId: 'totals-fork-start', days: {}, compactions: [], last }))

  await compact()

  const [row] = totals().compactions
  expect(row.isLate).toBeUndefined()
  expect(Date.parse(row.at) - last.at).toBeGreaterThan(300_000)
})

// tests/test_ctx_report.py costs the same requests.
test('totals: a cold request is charged as written only for what it did not read', async ($, on) => {
  const counts: [number, number][] = [[180_000, 20_000], [20_000, 82_000], [25_000, 85_000]]
  const { step, compact, totals } = await accounted($, on, 'totals-prefix', counts, { reply: { ...HIDE_1, usage: SCENARIO_FORK }, messages: HUGE_HISTORY })

  await step()
  await compact()
  await step()
  await step()

  const [row] = totals().compactions
  expect(row.later['claude-opus-5-5']).toMatchObject({ requests: 1, cold: [[25_000, '1h']], read: 25_000, write1h: 77_000 })
  expect(evaluateCompaction(row)).toEqual({ costs: { mod: 1.401, claude: 1.272, none: 1.445 } })
})

// tests/test_ctx_report.py costs the same requests.
test('totals: a later request that lost the cache for no known reason is cold in all three costs', async ($, on) => {
  const counts: [number, number][] = [[180_000, 20_000], [20_000, 82_000], [0, 110_000]]
  const { step, compact, totals } = await accounted($, on, 'totals-lost', counts, { reply: { ...HIDE_1, usage: SCENARIO_FORK }, messages: HUGE_HISTORY })

  await step()
  await compact()
  await step()
  await step()

  const [row] = totals().compactions
  expect(row.later['claude-opus-5-5']).toMatchObject({ requests: 1, cold: [[0, '1h']], read: 0, write1h: 102_000 })
  expect(evaluateCompaction(row)).toEqual({ costs: { mod: 1.596, claude: 1.467, none: 1.64 } })
})

test('totals: compactions with no request between them are one row', async ($, on) => {
  const { step, compact, totals } = await accounted($, on, 'totals-together', [[90_000, 10_000], [20_000, 55_000]], { reply: { ...HIDE_1, usage: SCENARIO_FORK } })

  await step()
  // 40000 and 80000 characters saved: 10000 and 20000 tokens.
  await compact(history('x'.repeat(40_192), BIG))
  await compact(history('x'.repeat(80_192), BIG))
  await step()

  expect(totals().compactions).toHaveLength(1)
  // 100000 cached less 30000 condensed and 20000 read.
  expect(totals().compactions[0]).toMatchObject({
    savedChars: 120_000,
    hidden: 2,
    sizeBefore: 100_000,
    fork: { input: 2000, cacheRead: 400_000, cacheWrite: 4000, output: 6000 },
    first: { read: 20_000, write1h: 55_000 },
  })
  expect(messagesRewritten(totals())).toEqual([['messages_rewritten', 1, 50_000]])
})

test('totals: new text after a compaction is no rewrite and no break', async ($, on) => {
  const { step, compact, totals } = await accounted($, on, 'totals-new-text', [[90_000, 10_000], [50_000, 12_000]], { reply: { ...HIDE_1, usage: SCENARIO_FORK } })

  await step()
  // 200000 characters saved: 50000 tokens, all that the request did not read.
  await compact(history('x'.repeat(200_193), BIG))
  await step()

  expect(totals().compactions[0]).toMatchObject({ savedChars: 200_000, first: { isCold: false, read: 50_000, write1h: 12_000, size: 62_000 } })
  expect(messagesRewritten(totals())).toEqual([])
})

test('totals: a rewind after a compaction is no cold miss', async ($, on) => {
  const counts: [number, number][] = [[180_000, 20_000], [20_000, 82_000], [60_000, 500]]
  const { step, compact, totals } = await accounted($, on, 'totals-rewind', counts, { reply: { ...HIDE_1, usage: SCENARIO_FORK }, messages: HUGE_HISTORY })

  await step()
  await compact()
  await step()
  await step()

  expect(totals().compactions[0].later['claude-opus-5-5']).toMatchObject({ requests: 1, cold: [] })
  // The break after the compaction still counts; the rewind is none.
  expect(messagesRewritten(totals())).toEqual([['messages_rewritten', 1, 80_000]])
})

test('totals: a model switch right after a compaction would have written the history anyway', async ($, on) => {
  const { step, compact, totals } = await accounted($, on, 'totals-switch', [[90_000, 10_000], [0, 80_000, 'claude-sonnet-5-6']], { reply: HIDE_1 })

  await step()
  await compact()
  await step()

  const [row] = totals().compactions
  expect(row.first).toMatchObject({ model: 'claude-sonnet-5-6', isCold: true, read: 0, write1h: 80_000 })
  // No fork usage in this reply: nothing paid for it. None: 100000 written at 4; Claude's own: 25000 read, 70000 written.
  expect(evaluateCompaction({ ...row, fork: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } })).toEqual({ costs: { mod: 0.32, claude: 0.4045, none: 0.4 } })
})

// Every automatic compaction of a real session is an idle one, just before the lifetime of the cache ends.
async function idleCompaction($: any, on: any, sessionId: string, minutesAgo: number, next: [number, number, string?]) {
  const usage = { input_tokens: 0, output_tokens: 3000, cache_read_input_tokens: 433_000, cache_creation_input_tokens: 2000 }
  const messages = history('x'.repeat(564_193), BIG)
  const { seen, step, compact, totals } = await accounted($, on, sessionId, [next], { reply: { ...HIDE_1, usage }, messages })
  const last = { tokens: 433_000, at: Date.now() - minutesAgo * 60_000, model: 'claude-opus-5-5', ttl: '1h', causes: [] }
  seen.files.put(`${DATA_DIRECTORY}/totals/${sessionId}.json`, JSON.stringify({ sessionId, days: {}, compactions: [], last }))

  await compact()
  await step()

  return { seen, row: totals().compactions[0] }
}

test('totals: after an idle compaction, the time since the last request says whether the cache would have lasted', async ($, on) => {
  const { row } = await idleCompaction($, on, 'totals-idle', 62, [21_000, 133_000])

  expect(row).toMatchObject({ savedChars: 564_000, sizeBefore: 433_000, isLate: true, first: { isCold: true, read: 21_000, write1h: 133_000 } })
  // Without the compaction all but the 21000 still read would have been written again. The fork read the whole history,
  // but without the mod nothing keeps it cached: Claude's own summary call would have kept the 25000 of the prefix.
  expect(evaluateCompaction(row)).toEqual({ costs: { mod: 1.2308, claude: 3.936, none: 3.3002 } })
  expect(evaluateCompaction({ ...row, isLate: undefined }).costs?.claude).toBe(0.7536)
})

test('totals: a return within the lifetime pays the rewrite of an idle compaction', async ($, on) => {
  const { seen, row } = await idleCompaction($, on, 'totals-back', 55, [21_000, 133_000])

  expect(row.first.isCold).toBe(false)
  expect(evaluateCompaction(row)).toEqual({ costs: { mod: 1.2308, claude: 0.7536, none: 0.0866 } })

  const lines = [...seen.files.files].filter(([path]: any) => path.endsWith('totals-back.jsonl')).flatMap(([, text]: any) => text.trim().split('\n').map((line: string) => JSON.parse(line)))
  const compaction = lines.find((line: any) => line.event === 'compaction')
  expect(compaction).toMatchObject({ sizeBefore: 433_000, idleSeconds: 3300, proposedCuts: 0 })
  // By kind: the outputs went, the state note came, and together that is what was saved.
  const count = (chars: Record<string, number>) => Object.values(chars).reduce((sum, value) => sum + value, 0)
  expect(count(compaction.charsBefore) - count(compaction.charsAfter)).toBe(564_000)
  expect(compaction.charsAfter.state).toBeGreaterThan(0)
  expect(compaction.charsAfter.toolOutputs).toBeLessThan(compaction.charsBefore.toolOutputs - 564_000)
  expect(compaction.forkMilliseconds).toBeGreaterThanOrEqual(0)
  expect(lines.find((line: any) => line.event === 'after')).toMatchObject({ compactionAt: compaction.timestamp, read: 21_000, write: 133_000, isCold: false })
  expect(row.at).toBe(compaction.timestamp)
})

test('totals: a request that hit the cache an hour after the last one is cold for the row too', async ($, on) => {
  const { row } = await idleCompaction($, on, 'totals-kept-warm', 62, [290_000, 1000])

  expect(row.first.isCold).toBe(true)
  // tests/test_ctx_report.py costs the same requests: the compaction 54 minutes after the last one, so not late.
  // Of the 290000 read, only the 25000 of the prefix would have survived without the fork: none writes the rest.
  expect(evaluateCompaction({ ...row, isLate: undefined })).toEqual({ costs: { mod: 0.2286, claude: 0.7536, none: 3.269 } })
})

// The first fork finds 21000 cached and writes the rest, the second reads it all: tests/test_ctx_report.py has
// the same two cases.
async function twoCompactions($: any, on: any, sessionId: string, ttl: '5m' | '1h', idleMilliseconds: number, pause: number) {
  // One reply object, changed between the compactions: the stand copies the setup, not what it holds.
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 21_000, cache_creation_input_tokens: 0 }
  const { seen, compact, totals } = await accounted($, on, sessionId, [], { reply: decide({ hide: [2] }, usage) })
  const last = { tokens: 300_000, at: Date.now() - idleMilliseconds, model: 'claude-opus-5-5', ttl, causes: [] }
  seen.files.put(`${DATA_DIRECTORY}/totals/${sessionId}.json`, JSON.stringify({ sessionId, days: {}, compactions: [], last }))

  await compact()
  for (const end = Date.now() + pause; Date.now() < end; ) continue
  usage.cache_read_input_tokens = 300_000
  await compact()

  return totals().compactions
}

test('totals: two compactions folded into one are late as the first was', async ($, on) => {
  const rows = await twoCompactions($, on, 'totals-fold-late', '1h', 65 * 60_000, 0)

  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ isLate: true, forkRead: 21_000 })
  expect(evaluateCompaction(rows[0])).toEqual({ costs: { mod: 0.0642, claude: 2.3382, none: 0 } })
})

test('totals: two compactions folded into one are not late when the first was not', async ($, on) => {
  const rows = await twoCompactions($, on, 'totals-fold-warm', '5m', 299_800, 400)

  expect(rows[0].isLate).toBeUndefined()
  expect(evaluateCompaction(rows[0])).toEqual({ costs: { mod: 0.0642, claude: 0.162, none: 0 } })
})

// tests/test_ctx_report.py costs the same requests.
test('totals: a model switch that drops no cache is warm in all three costs', async ($, on) => {
  const { row } = await idleCompaction($, on, 'totals-switch-warm', 0, [21_000, 22_000, 'claude-sonnet-5-5'])

  expect(row.first.isCold).toBe(false)
  expect(evaluateCompaction(row)).toEqual({ costs: { mod: 0.2527, claude: 0.4711, none: 0.0433 } })
})

// Task reports: the notification of a background task is a user row, but not the user's words.
const notification = (task: string, toolUse: string, summary = `Agent ${task} finished`) =>
  `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${toolUse}</tool-use-id>\n<output-file>/tasks/${task}.output</output-file>\n<status>completed</status>\n<summary>${summary}</summary>\n<result>${BODY}</result>\n</task-notification>`
const report = (task: string, toolUse: string) => ({ role: 'user', text: notification(task, toolUse), toolUses: [], handle: `h-report-${task}-${toolUse}` }) as const
const REPORT = report('a1', 'toolu_a')

test('reports: the list shows a notification as a report under its summary', async ($, on) => {
  const messages = [user('start'), { ...REPORT, text: `${REPORT.text}\n\n` }, done]
  const { seen } = await run($, on, { reply: KEEP, messages })

  expect(seen.forks[0]).toContain(`2 | report | ${REPORT.text.length + 2} chars | "Agent a1 finished"`)
})

test('reports: without a summary the list shows the flattened text', async ($, on) => {
  const text = REPORT.text.replace('<summary>Agent a1 finished</summary>\n', '')
  const { seen } = await run($, on, { reply: KEEP, messages: [user('start'), { ...REPORT, text }, done] })

  expect(seen.forks[0]).toContain(`chars | "<task-notification> <task-id>a1</task-id> <tool-use-id>toolu_a</tool-use-id> <ou...`)
})

for (const [name, text] of [
  ['without a tool-use id', REPORT.text.replace('<tool-use-id>toolu_a</tool-use-id>\n', '')],
  ['with words before it', `look at this\n${REPORT.text}`],
  ['with words after it', `${REPORT.text}\nwhy did it fail?`],
  ['that only begins like a notification', '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>toolu_a</tool-use-id>\nand so on'],
  ['of two notifications with words between them', `${REPORT.text}\ncompare the two\n${notification('a2', 'toolu_b')}`],
  ['with a dot in an id', notification('a.1', 'toolu_a')],
] as const) {
  test(`reports: a row ${name} is the user's and stays`, async ($, on) => {
    const messages = [user('start'), ...step('t1'), { role: 'user', text, toolUses: [] } as const, done]
    const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 3)] }), messages })

    expect(seen.forks[0]).toContain(`3 | user | ${text.length} chars`)
    expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), messages[3], STATE, done])
  })
}

test('reports: a row with tool results as well is the user\'s', async ($, on) => {
  const mixed = { ...result('t1', 'ok'), text: REPORT.text }
  const messages = [user('start'), call('t1', 'Bash', { command: 'cmd t1' }), mixed, ...step('t2'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(4, 4)] }), messages })

  expect(seen.forks[0]).toContain(`3 | user | ${REPORT.text.length + 2} chars`)
  expect(out.messages[2]).toEqual(mixed)
})

test('reports: a cut removes the reports in it, user words stay and the note id ends on the last report', async ($, on) => {
  const messages = [user('start'), ...step('t1'), REPORT, user('go on'), report('a1', 'toolu_b'), done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 5)] }), messages })

  expect(out.messages).toEqual([messages[0], noteOf('t1..a1@toolu_b'), messages[4], STATE, done])
  expect(seen.logs[0]).toContain('cut 1 steps and 2 reports into 1 notes')
  const line = compactionLines(seen.files)[0]
  expect(line).toMatchObject({ outcome: 'stands', cuts: 1, cutSteps: 1, cutReports: 2 })
  // A report is counted apart from the user's words.
  const reportChars = REPORT.text.length + report('a1', 'toolu_b').text.length
  expect(line.charsBefore).toMatchObject({ reports: reportChars, userText: 'start'.length + 'go on'.length })
  expect(line.charsAfter).toMatchObject({ reports: 0, userText: 'start'.length + 'go on'.length })
})

test('reports: a cut may hold only reports, and a step without a call at its edge stays', async ($, on) => {
  const messages = [user('start'), say('waiting for both'), REPORT, report('a2', 'toolu_b'), done]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 4)] }), messages })

  expect(out.messages).toEqual([messages[0], messages[1], noteOf('a1@toolu_a..a2@toolu_b'), STATE, done])
})

test('reports: an earlier note with report ids folds into a new one', async ($, on) => {
  const messages = [user('start'), noteRow('a1@toolu_a', 'a1@toolu_a'), ...step('t1'), done]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 3)] }), messages })

  expect(out.messages).toEqual([messages[0], noteOf('a1@toolu_a..t1'), STATE, done])
})

test('reports: one outside every cut stays as it is, and its number under hide is ignored', async ($, on) => {
  const messages = [user('start'), ...step('t1'), REPORT, done]
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)], hide: [3] }), messages })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), REPORT, STATE, done])
  expect(out.messages[2].handle).toBe(REPORT.handle)
})

test('reports: a history whose only actionable unit is a report is offered to the fork', async ($, on) => {
  const messages = [user('start'), REPORT, done]
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages })

  expect(seen.forks).toHaveLength(1)
  expect(out.messages).toEqual([messages[0], noteOf('a1@toolu_a..a1@toolu_a'), STATE, done])
  expect(compactionLines(seen.files)[0]).toMatchObject({ offered: 1, cutSteps: 0 })
})

test('reports: a note not shorter than the report it replaces is dropped', async ($, on) => {
  const messages = [user('start'), REPORT, done]
  const { seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2, 'n'.repeat(REPORT.text.length))] }), messages })

  expect(compactionLines(seen.files)[0]).toMatchObject({ outcome: 'fallback:no-valid-cut', droppedCuts: 1 })
})

test('reports: the fork prompt says what a report is and lets a range hold one', async ($, on) => {
  const { seen } = await run($, on, { reply: KEEP })

  expect(seen.forks[0]).toContain("A report is the result of a background task you started, not the user's words.")
  expect(seen.forks[0]).toContain('A range holds a step, a note or a report')
  expect(seen.forks[0]).toContain('User units stay where they are')
})

test('reports: reports cut by two compactions with no request between them add up', async ($, on) => {
  const reply = decide({ cuts: [cut(2, 2)] })
  const { step, compact, totals } = await accounted($, on, 'totals-reports', [[90_000, 10_000], [20_000, 55_000]], { reply: { ...reply, usage: SCENARIO_FORK } })

  await step()
  await compact([user('start'), REPORT, done])
  await compact([user('start'), report('a2', 'toolu_b'), done])
  await step()

  expect(totals().compactions).toHaveLength(1)
  expect(totals().compactions[0]).toMatchObject({ cuts: 2, cutSteps: 0, cutReports: 2 })
})

// Queued messages: they reached the model while it worked and stand in the transcript as attachment rows.
const resultRow = (id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', isSidechain: false, uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, ...extra })
const queuedRow = (prompt: unknown, commandMode = 'prompt', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'attachment', isSidechain: false, attachment: { type: 'queued_command', commandMode, prompt }, ...extra })
const textRow = (text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', isSidechain: false, uuid: `x-${text}`, message: { role: 'user', content: text }, ...extra })
const boundaryRow = JSON.stringify({ type: 'system', subtype: 'compact_boundary', isSidechain: false })
// The reply that ends `history`: it has no call.
const lastReply = JSON.stringify({ type: 'assistant', isSidechain: false, uuid: 'u-done', message: { id: 'm-done', role: 'assistant', content: [{ type: 'text', text: 'done' }] } })
const transcriptWith = (...rows: string[]) => [...rows, lastReply].join('\n')

const WAIT = built('wait, check the logs first')
const ALSO = built('<agent-message from="helper">the build is green</agent-message>')

test('queued: a cut step gives its message back word for word, after the note, in order with user units', async ($, on) => {
  const messages = [user('start'), ...step('t1'), user('mid'), ...step('t2'), done]
  const transcript = transcriptWith(resultRow('t1'), queuedRow(WAIT.text), resultRow('t2'), queuedRow(ALSO.text, 'task-notification'))
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 4)] }), messages, transcript })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t2'), WAIT, messages[3], ALSO, STATE, done])
  const line = compactionLines(seen.files)[0]
  const added = WAIT.text.length + ALSO.text.length
  expect(line.savedChars).toBe(countChars(messages as any) + added - countChars(out.messages as any))
  expect(line.charsBefore.userText).toBe('start'.length + 'mid'.length + added)
  expect(seen.logs[0]).toContain(describeSizes([...messages, WAIT, ALSO], countChars(out.messages as any)))
  expect(splitUnits(out.messages as any)[2]).toMatchObject({ kind: 'user', start: 2 })
})

test('queued: several messages of one anchor and of two anchors in a cut stand before the uncut step after it', async ($, on) => {
  const messages = [user('start'), ...step('t1'), ...step('t2'), ...step('t3'), done]
  const transcript = transcriptWith(resultRow('t1'), queuedRow('one'), queuedRow('two'), resultRow('t2'), queuedRow('three'), resultRow('t3'))
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 3)] }), messages, transcript })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t2'), built('one'), built('two'), built('three'), messages[5], messages[6], STATE, done])
})

test('queued: a kept anchor restores nothing, one stubbed by hide restores after its step', async ($, on) => {
  const messages = history(BIG, BIG)
  const transcript = transcriptWith(resultRow('t1'), queuedRow(WAIT.text), resultRow('t2'), queuedRow(ALSO.text))
  const { out } = await run($, on, { reply: HIDE_1, messages, transcript })

  expect(out.messages.map((message: any) => message.text).filter((text: string) => text !== '')).toEqual(['start', WAIT.text, TEXTS.buildState('s'), 'done'])
  expect(out.messages[3]).toEqual(WAIT)
})

test('queued: a row never parts parallel or crossed results', async ($, on) => {
  const messages = [user('start'), a1, a2, result('t1', BIG), a3, result('t2', BIG), result('t3', 'three'), done]
  const transcript = transcriptWith(replyRow('m2', 't1'), replyRow('m2', 't2'), resultRow('t1'), queuedRow(WAIT.text), resultRow('t2'), resultRow('t3'))
  const { out } = await run($, on, { reply: HIDE_1, messages, transcript })

  expect(out.messages.map((message: any) => message.text)).toEqual(['start', '', '', '', '', '', '', WAIT.text, TEXTS.buildState('s'), 'done'])
  expect(findPartedCall(out.messages)).toBeUndefined()
})

test('queued: a row stands after a result that came in a row with words', async ($, on) => {
  const mixed = { ...result('t2', 'two'), text: 'stop' }
  const messages = [user('start'), a1, a2, result('t1', BIG), mixed, done]
  const transcript = transcriptWith(resultRow('t1'), queuedRow(WAIT.text), resultRow('t2'))
  const { out } = await run($, on, { reply: HIDE_1, messages, transcript })

  expect(out.messages.slice(4)).toEqual([mixed, WAIT, STATE, done])
})

test('queued: a cut leaves a report with an id to recall, one without a tool-use id is restored', async ($, on) => {
  const nameless = '<task-notification>\n<task-id>a2</task-id>\n<summary>finished</summary>\n</task-notification>'
  const transcript = transcriptWith(resultRow('t1'), queuedRow(notification('a1', 'toolu_a'), 'task-notification'), queuedRow(nameless, 'task-notification'))
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages: history(BIG, BIG), transcript })

  expect(out.messages.filter((message: any) => message.text.includes('<task-notification>'))).toEqual([built(nameless)])
})

test('queued: a report with an id comes back when hide only rebuilds its anchor', async ($, on) => {
  const transcript = transcriptWith(resultRow('t1'), queuedRow(notification('a1', 'toolu_a'), 'task-notification'))
  const { out } = await run($, on, { reply: HIDE_1, messages: history(BIG, BIG), transcript })

  expect(out.messages[3]).toEqual(built(notification('a1', 'toolu_a')))
})

for (const [name, rows] of [
  ['before a compact boundary', [resultRow('t1'), queuedRow(WAIT.text), boundaryRow]],
  ['in a sidechain', [resultRow('t1'), queuedRow(WAIT.text, 'prompt', { isSidechain: true })]],
  ['after a sidechain result only', [resultRow('t1', { isSidechain: true }), queuedRow(WAIT.text)]],
  ['after an unknown result', [resultRow('t9'), queuedRow(WAIT.text)]],
  ['behind a row with words of the user', [resultRow('t1'), textRow('stop'), queuedRow(WAIT.text)]],
  ['behind a compact boundary, before any result', [resultRow('t1'), boundaryRow, queuedRow(WAIT.text)]],
  ['after a result from the pending start on', [resultRow('t2'), queuedRow(WAIT.text)]],
  ['that is only text in a tool output', [resultRow('t1', { toolUseResult: queuedRow(WAIT.text) })]],
  ['that is only a nested row of a tool result', [resultRow('t1', { toolUseResult: JSON.parse(queuedRow(WAIT.text)) })]],
  ['with no text', [resultRow('t1'), queuedRow([{ type: 'image' }])]],
] as const) {
  test(`queued: a message ${name} is not restored`, async ($, on) => {
    const messages = openHistory(BIG, BIG)
    const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript: rows.join('\n') })

    expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), STATE, ...messages.slice(3)])
  })
}

test('queued: a prompt of blocks gives its text, and the history core gets holds it', async ($, on) => {
  const prompt = [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }]
  const transcript = transcriptWith(resultRow('t1'), queuedRow(prompt))
  const { seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages: history(BIG, BIG), transcript, window: WINDOW, compactionWindow: 100 })

  expect(seen.nexts[0].messages.filter((message: any) => message.text === 'one\ntwo')).toEqual([built('one\ntwo')])
})

for (const [name, rows] of [
  ['a meta row', [resultRow('t1'), textRow('the text of a skill', { isMeta: true }), queuedRow(WAIT.text)]],
  ['a sidechain result', [resultRow('t1'), resultRow('t9', { isSidechain: true }), queuedRow(WAIT.text)]],
] as const) {
  test(`queued: a message behind ${name} is restored`, async ($, on) => {
    const messages = openHistory(BIG, BIG)
    const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript: rows.join('\n') })

    expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), WAIT, STATE, ...messages.slice(3)])
  })
}

test('queued: a row does not jump over an open step that holds no result of an earlier call', async ($, on) => {
  const mixed = { ...result('t2', 'two'), text: 'stop' }
  const messages = [user('start'), ...step('t1'), a2, mixed, done]
  const transcript = transcriptWith(resultRow('t1'), queuedRow(WAIT.text), resultRow('t2'))
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript })

  expect(out.messages).toEqual([messages[0], noteOf('t1..t1'), WAIT, a2, mixed, STATE, done])
})

test('queued: a restored row stands before the note of the cut that begins where it is placed', async ($, on) => {
  const messages = history(BIG, BIG, BIG)
  const transcript = transcriptWith(resultRow('t1'), queuedRow(WAIT.text))
  const { out } = await run($, on, { reply: decide({ cuts: [cut(3, 3)], hide: [2] }), messages, transcript })

  expect(out.messages.slice(3, 5)).toEqual([WAIT, noteOf('t2..t2')])
})

test('queued: the size check counts the restored characters on both sides', async ($, on) => {
  const long = built('q'.repeat(20_000))
  const messages = history(BIG, BIG)
  const before = countChars(messages as any)
  const after = countChars([messages[0], noteOf('t1..t1'), long, ...messages.slice(3, -1), STATE, done] as any)
  // Between the estimate that counts the restored text before the edit and the one that does not.
  const compactionWindow = Math.round((100_000 * (after / (before + long.text.length) + after / before)) / 2 / 0.8)
  const transcript = transcriptWith(resultRow('t1'), queuedRow(long.text))
  const { out, seen } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages, transcript, totalTokens: 100_000, compactionWindow })

  expect(seen.nexts).toHaveLength(0)
  expect(out.messages[2]).toEqual(long)
})

test('queued: a cut and recall of its note lose no report, one behind a meta row included', async ($, on) => {
  const text = notification('a1', 'toolu_a')
  const transcript = transcriptWith(replyRow('m1', 't1'), resultRow('t1'), textRow('the text of a skill', { isMeta: true }), queuedRow(text, 'task-notification'), replyRow('m2', 't2'), resultRow('t2'))
  const { out } = await run($, on, { reply: decide({ cuts: [cut(2, 2)] }), messages: history(BIG, BIG), transcript })
  const recalled = await $.tool.call({ tool: 'mcp__ctx__recall', id: 't1..t1' })

  expect(out.messages[1]).toEqual(noteOf('t1..t1'))
  expect(recalled.result).toContain('<summary>Agent a1 finished</summary>')
})

test('queued: the fork prompt says what becomes of messages and reports that came mid-turn', async ($, on) => {
  const { seen } = await run($, on, { reply: KEEP })

  expect(seen.forks[0]).toContain('user messages that came while you worked stay too, though not listed.')
  expect(seen.forks[0]).toContain('leaves with the step before it when that is cut, so put its findings in the note.')
})
