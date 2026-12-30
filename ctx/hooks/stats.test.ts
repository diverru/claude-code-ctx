import { expect, test } from 'claude-code/testing'
import { getPrice } from './cost'
import { DATA_DIRECTORY, engine, LEDGER_DIRECTORY, startSession } from './test-support'
import { getDayKey, getWindowStart } from './totals'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const ago = (days: number) => new Date(NOW - days * DAY).toISOString()
const dayOf = (days: number) => getDayKey(NOW - days * DAY)
const OPUS = 'claude-opus-5-5'
const totalsFile = (sessionId: string) => `${DATA_DIRECTORY}/totals/${sessionId}.json`
const ledgerFile = (sessionId: string) => `${LEDGER_DIRECTORY}/${sessionId}.jsonl`
const TITLE = 'Context mod: all sessions of all accounts on this install, last 7 days'
const FOOTER = 'Dollars at API prices, not a subscription bill. Details: /ctx-stats full'

const sums = (extra: Record<string, number> = {}) => ({ requests: 10, input: 1000, cacheRead: 1_000_000, write5m: 0, write1h: 100_000, output: 20_000, ...extra })
const day = (extra: Record<string, unknown> = {}) => ({ models: { [OPUS]: sums() }, misses: [], recalls: 0, recallChars: 0, ...extra })
const miss = (cause: string, write1h: number, extra: Record<string, unknown> = {}) => ({ cause, model: OPUS, count: 1, write5m: 0, write1h, ...extra })

const following = (requests: number, extra: Record<string, unknown> = {}) => ({ requests, cold: [], read: 200_000 * requests, write5m: 0, write1h: 0, ...extra })
// 300000 tokens before, 100000 condensed: the first request reads 20000 and writes 180000 of them.
const first = { model: OPUS, ttl: '1h', isCold: false, size: 210_000, read: 20_000, write5m: 0, write1h: 180_000 }

const compaction = (days: number, extra: Record<string, unknown> = {}) => ({
  at: ago(days),
  isStanding: true,
  isClosed: false,
  trigger: 'auto',
  hidden: 1,
  savedChars: 400_000,
  cutSteps: 5,
  cutReports: 3,
  cuts: 2,
  fork: { input: 1000, cacheRead: 100_000, cacheWrite: 2000, output: 3000 },
  forkModel: OPUS,
  forkTtl: '1h',
  sizeBefore: 300_000,
  first,
  later: { [OPUS]: following(20, { cold: [[0, '1h']], read: 3_800_000, write1h: 200_000 }) },
  ...extra,
})
const legacy = (days: number) => ({ at: ago(days), isStanding: true, isClosed: true, hidden: 1, savedChars: 4000 })

const putTotals = (stand: ReturnType<typeof engine>, sessionId: string, extra: Record<string, unknown>, mtimeMs?: number) =>
  stand.put(totalsFile(sessionId), JSON.stringify({ sessionId, days: {}, compactions: [], ...extra }), mtimeMs)

function fill(on: any) {
  const stand = engine(on)
  putTotals(stand, 'aaaaaaaa-1', {
    days: { [dayOf(1)]: day({ misses: [miss('ttl_expired_1h', 80_000)], recalls: 2, recallChars: 400 }) },
    compactions: [
      compaction(1),
      compaction(0.9, { trigger: 'manual', later: { [OPUS]: following(3) } }),
      compaction(0.8, { isStanding: false, isClosed: true, first: undefined, later: {} }),
    ],
  })
  putTotals(stand, 'bbbbbbbb-2', { days: { [dayOf(10)]: day({ misses: [miss('messages_rewritten', 0, { count: 2, write5m: 1000 })] }) } }, NOW - 10 * DAY)
  putTotals(stand, 'cccccccc-3', { days: { [dayOf(40)]: day() } }, NOW - 40 * DAY)
  // Recorded before the totals: only its ledger. A session with totals takes no rows from its ledger.
  const old = { event: 'compaction', timestamp: ago(2), sessionId: 'dddddddd-4', transcriptPath: '/t/d.jsonl', trigger: 'auto', outcome: 'stands', isSummarized: false, offered: 1, hidden: 3, savedChars: 8000, fork: { input: 10, cacheRead: 1000, cacheWrite: 20, output: 30 } }
  // Neither installed nor forked: no row, as in the live accounting.
  const empty = { ...old, outcome: 'no-candidates', isSummarized: true, offered: 0, hidden: 0, savedChars: 0, fork: undefined }
  stand.put(ledgerFile('dddddddd-4'), `${JSON.stringify(old)}\n${JSON.stringify(empty)}\n{not json\n`)
  stand.put(ledgerFile('aaaaaaaa-1'), `${JSON.stringify({ ...old, sessionId: 'aaaaaaaa-1' })}\n`)

  return stand
}

const command = ($: any, args: string) => $.command.run({ command: 'ctx-stats', args })
const run = async ($: any, args: string) => (await command($, args)).text as string
const cells = (text: string, start: string) => text.split('\n').find(line => line.startsWith(start))?.trim().split(/\s{2,}/)

test('stats: the command is registered', async ($, on) => {
  fill(on)
  const { commands } = await startSession($, on)

  expect(commands.map(one => one.name)).toEqual(['ctx-stats'])
})

test('stats: the summary sets the cost with the mod beside Claude\'s own compaction and none', async ($, on) => {
  const stand = fill(on)
  await startSession($, on)
  const result = await command($, '')

  expect(result.isTextDisplayOnly).toBe(true)
  expect(result.text).toBe(
    [
      TITLE,
      '',
      'All main conversations: 1 session, $1.40',
      '',
      'Compactions by the mod: 3 (2 automatic, 1 by hand)',
      "Handed to Claude's own summary: 1",
      "Average size: 300k -> 210k tokens (Claude's own ends at about 95k)",
      '',
      'Condensing and carrying the history of 2 of them, up to the next compaction:',
      '  $5.57 with the mod',
      "  about $2.63 with Claude's own compaction, about $3.84 with none",
      '1 older one has no cost recorded',
      'Forks that installed nothing: 1, $0.10',
      '',
      'Cache went cold 1 time, cost $0.62, mostly after a pause over an hour',
      FOOTER,
    ].join('\n'),
  )
  // Once each, also for a session with totals: its ledger says what was handed to core.
  for (const path of [ledgerFile('aaaaaaaa-1'), ledgerFile('dddddddd-4')]) expect(stand.reads.filter(read => read === path)).toHaveLength(1)
  expect(stand.reads.filter(path => path.startsWith('/t/'))).toEqual([])
})

test('stats: a rewrite of history is no cold cache, and another period is named in the hint', async ($, on) => {
  fill(on)
  await startSession($, on)
  const text = await run($, '30')

  expect(text).toContain('last 30 days')
  expect(text).toContain('Cache went cold 1 time, cost $0.62, mostly after a pause over an hour')
  expect(text).toContain('Details: /ctx-stats full 30')
})

test('stats: rows of an earlier version have no trigger and no dollars', async ($, on) => {
  const stand = engine(on)
  // A fork of 0.4.0 that installed nothing: its model and lifetime are there, `later` is not.
  const oldFork = { ...legacy(1), isStanding: false, fork: { input: 0, cacheRead: 0, cacheWrite: 100_000, output: 0 }, forkModel: 'claude-opus-5-6', forkTtl: '1h' }
  putTotals(stand, 'bbbbbbbb-2', { compactions: [legacy(1), legacy(2), oldFork] })
  await startSession($, on)

  expect(await run($, '')).toBe(
    [TITLE, '', 'Compactions by the mod: 2 (2 unknown)', '', '2 older ones have no cost recorded', 'Forks that installed nothing: 1', '', FOOTER].join('\n'),
  )
  expect(cells(await run($, 'full'), 'total ')?.slice(-3)).toEqual(['unknown', 'unknown', 'unknown'])
})

test('stats: compactions of this version without a cost are not called older', async ($, on) => {
  const stand = engine(on)
  putTotals(stand, 'aaaaaaaa-1', { compactions: [compaction(1, { sizeBefore: undefined })] })
  await startSession($, on)

  expect(await run($, '')).toContain('1 compaction has no cost recorded')
})

test('stats: a compaction with no request after it stays out of the sizes and the costs', async ($, on) => {
  const stand = engine(on)
  // The second has only its fork so far.
  const waiting = compaction(0.5, { trigger: 'own', sizeBefore: 900_000, first: undefined, later: {} })
  putTotals(stand, 'aaaaaaaa-1', { compactions: [compaction(1), waiting] })
  await startSession($, on)
  const text = await run($, '')

  expect(text).toContain('Compactions by the mod: 2 (1 automatic, 1 by the agent)')
  expect(text).toContain('Average size: 300k -> 210k tokens')
  expect(text).toContain('Condensing and carrying the history of 1 of them, up to the next compaction:\n  $3.90 with the mod')
  expect(text).toContain('1 has no request after it and is not compared')

  const full = await run($, 'full')
  const rows = full.split('\n').filter(line => line.startsWith('aaaaaaaa')).map(line => line.trim().split(/\s{2,}/))

  expect(rows.map(row => [row[2], row[9], ...row.slice(-3)])).toEqual([['auto', '210000', '$3.90', '$1.85', '$3.60'], ['agent', '-', '-', '-', '-']])
  expect(cells(full, 'total ')?.slice(-3)).toEqual(['$3.90', '$1.85', '$3.60'])
  expect(full).toContain('- = no request after it; the total leaves it out.')
  expect(full).not.toContain('unknown = ')
})

test('stats: with nothing to compare there is no cost block', async ($, on) => {
  const stand = engine(on)
  const waiting = compaction(1, { first: undefined, later: {} })
  putTotals(stand, 'aaaaaaaa-1', { compactions: [waiting, waiting] })
  await startSession($, on)

  expect(await run($, '')).toBe([TITLE, '', 'Compactions by the mod: 2 (2 automatic)', '', '2 have no request after them and are not compared', '', FOOTER].join('\n'))
  const full = await run($, 'full')
  expect(cells(full, 'total ')?.slice(-3)).toEqual(['-', '-', '-'])
  expect(full).toContain('- = no request after it; the total leaves it out.')
  expect(full).not.toContain('unknown = ')
})

test('stats: a compaction with no request after it only waits, also when its model has no price', async ($, on) => {
  const stand = engine(on)
  putTotals(stand, 'aaaaaaaa-1', { compactions: [compaction(1, { forkModel: 'claude-haiku-5-5', first: undefined, later: {} })] })
  await startSession($, on)

  expect(await run($, '')).toBe([TITLE, '', 'Compactions by the mod: 1 (1 automatic)', '', '1 has no request after it and is not compared', '', FOOTER].join('\n'))
  const full = await run($, 'full')
  expect(cells(full, 'aaaaaaaa')?.slice(-3)).toEqual(['-', '-', '-'])
  expect(full).not.toContain('No price for the model')
})

test('stats: a fork without a cost is counted apart from the known one', async ($, on) => {
  const stand = engine(on)
  const unused = compaction(1, { isStanding: false, first: undefined, later: {} })
  const older = { ...legacy(1), isStanding: false, fork: unused.fork }
  putTotals(stand, 'aaaaaaaa-1', { compactions: [unused, older] })
  await startSession($, on)

  expect(await run($, '')).toContain('Forks that installed nothing: 2, $0.10 for 1 of them')
})

test('stats: a session that has only its ledger says who started its compaction', async ($, on) => {
  const stand = engine(on)
  const event = { event: 'compaction', timestamp: ago(1), sessionId: 'dddddddd-4', trigger: 'own', outcome: 'stands', isSummarized: false, hidden: 1, savedChars: 4000 }
  stand.put(ledgerFile('dddddddd-4'), JSON.stringify(event))
  await startSession($, on)

  expect(await run($, '')).toContain('Compactions by the mod: 1 (1 by the agent)')
  expect(cells(await run($, 'full'), 'dddddddd')?.[2]).toBe('agent')
})

test('stats: what went to core is counted from the ledgers of the window, precomputes aside', async ($, on) => {
  const stand = engine(on)
  putTotals(stand, 'aaaaaaaa-1', {})
  const event = (days: number, outcome: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ event: 'compaction', timestamp: ago(days), sessionId: 'aaaaaaaa-1', trigger: 'auto', outcome, isSummarized: false, ...extra })
  const summarized = { isSummarized: true }
  stand.put(ledgerFile('aaaaaaaa-1'), [event(1, 'core', summarized), event(1, 'skip'), event(1, 'core-skip'), event(1, 'fallback:core-error')].join('\n'))
  const own = { trigger: 'own' }
  stand.put(
    ledgerFile('aaaaaaaa-1.2'),
    [
      event(1, 'no-candidates', summarized),
      event(1, 'kept-all', own),
      event(1, 'fallback:no-saving', own),
      event(1, 'stands', own),
      event(1, 'skip', { trigger: 'precompute' }),
      event(10, 'core', summarized),
      event(10, 'skip'),
    ].join('\n'),
  )
  await startSession($, on)

  expect(await run($, '')).toBe([TITLE, '', 'Compactions by the mod: none', "Handed to Claude's own summary: 2, nothing compacted: 5", '', FOOTER].join('\n'))
  expect(await run($, 'full')).toContain("Compactions by the mod: none.\nHanded to Claude's own summary: 2, nothing compacted: 5\n")
})

test('stats: an amount under a cent is not zero', async ($, on) => {
  const stand = engine(on)
  putTotals(stand, 'aaaaaaaa-1', { days: { [dayOf(0)]: day({ models: { [OPUS]: sums({ input: 100, cacheRead: 0, write1h: 0, output: 0 }) } }) } })
  await startSession($, on)

  expect(cells(await run($, 'full'), dayOf(0))?.[5]).toBe('<$0.01')
  expect(await run($, '')).toBe([TITLE, '', 'All main conversations: 1 session, <$0.01', '', 'Compactions by the mod: none', '', FOOTER].join('\n'))
})

test('stats: a model without a price stays out of the dollars and is counted', async ($, on) => {
  const stand = engine(on)
  const haiku = 'claude-haiku-5-5'
  putTotals(stand, 'aaaaaaaa-1', {
    days: { [dayOf(0)]: { models: { [haiku]: sums(), [OPUS]: sums() }, misses: [miss('tools_changed', 50_000, { model: haiku })], recalls: 0, recallChars: 0 } },
    compactions: [compaction(0, { forkModel: haiku })],
  })
  await startSession($, on)

  expect(await run($, '')).toBe(
    [
      TITLE,
      '',
      'All main conversations: 1 session, $1.40',
      '',
      'Compactions by the mod: 1 (1 automatic)',
      '',
      'Cache went cold 1 time, mostly: tools changed',
      'No price for the model, left out: 10 requests, 1 compaction',
      FOOTER,
    ].join('\n'),
  )
})

test('stats: the full tables show each compaction, the breaks and the days in dollars', async ($, on) => {
  fill(on)
  await startSession($, on)
  const text = await run($, 'full 30')
  const lines = text.split('\n')

  const rows = lines.filter(line => line.startsWith('aaaaaaaa')).map(line => line.trim().split(/\s{2,}/).slice(2))
  // The fork, the first request and 20 later ones, one of them cold; Claude's own and none for the same requests.
  expect(rows).toEqual([
    ['auto', '5', '3', '2', '1', '100000', '300000', '210000', '21', '6000', '100000', '$3.90', '$1.85', '$3.60'],
    ['hand', '5', '3', '2', '1', '100000', '300000', '210000', '4', '6000', '100000', '$1.66', '$0.78', '$0.24'],
  ])
  expect(cells(text, 'dddddddd')?.slice(2)).toEqual(['auto', 'unknown', '0', 'unknown', '3', '2000', 'unknown', 'unknown', 'unknown', '60', '1000', 'unknown', 'unknown', 'unknown'])
  expect(text).toContain('unknown = not recorded or no price; the total leaves it out.')
  expect(text).toContain("Handed to Claude's own summary: 1")
  expect(lines[0]).toBe('Context mod: all sessions of all accounts on this install, last 30 days')
  expect(text).toContain('Per day (all main conversations, cost at API prices)')
  expect(cells(text, 'total ')).toEqual(['total', '3 stood', '10', '6', '4', '5', '202000', '12060', '201000', '$5.57', '$2.63', '$3.84'])
  expect(text).toContain('Forks that installed nothing: 1, $0.10; not in the table.')
  expect(cells(text, 'pause over an hour')).toEqual(['pause over an hour', '1', '80000', '$0.62'])
  expect(cells(text, 'history condensed or compacted')).toEqual(['history condensed or compacted', '2', '1000', '<$0.01'])
  expect(cells(text, dayOf(1))).toEqual([dayOf(1), '10', '1000000', '100000', '20000', '$1.40', '44%'])
  expect(cells(text, dayOf(10))).toEqual([dayOf(10), '10', '1000000', '100000', '20000', '$1.40', '0%'])
  expect(text).toContain('Recalls: 2 (400 characters returned).')
  expect(lines.slice(-2)).toEqual(["Dollars at API prices. claude: Claude Code's own compaction as measured (95k tokens after it);", 'none: the size before carried on. All three for the same requests at the same times.'])
  expect(Math.max(...lines.map(line => line.length))).toBeLessThanOrEqual(150)
})

test('stats: the day argument narrows the window', async ($, on) => {
  const stand = fill(on)
  await startSession($, on)
  const week = await run($, 'full')

  expect(week).toContain('last 7 days')
  expect(cells(week, dayOf(10))).toBeUndefined()
  expect(stand.reads).not.toContain(totalsFile('bbbbbbbb-2'))
  expect(cells(await run($, 'full 60'), dayOf(40))).toBeDefined()
})

test('stats: the tables are bounded and their totals cover the whole period', async ($, on) => {
  const stand = engine(on)
  const days = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [dayOf(index), day()]))
  // Ten causes, the one with more tokens written again the more expensive.
  days[dayOf(0)] = day({ misses: Array.from({ length: 10 }, (_, index) => miss(`cause_${index}`, 1_000_000 * (index + 1))) })
  putTotals(stand, 'aaaaaaaa-1', { days, compactions: Array.from({ length: 18 }, (_, index) => compaction(18 - index)) })
  await startSession($, on)
  const text = await run($, 'full 180')
  const lines = text.split('\n')

  expect(lines.filter(line => line.startsWith('aaaaaaaa'))).toHaveLength(15)
  expect(text).toContain('3 earlier ones are in the total.')
  expect(cells(text, 'total ')?.slice(0, 2)).toEqual(['total', '18 stood'])

  expect(lines.filter(line => /^\d{4}-/.test(line))).toHaveLength(14)
  expect(cells(text, dayOf(13))).toBeDefined()
  expect(cells(text, dayOf(14))).toBeUndefined()
  expect(text).toContain('6 earlier days are in the total.')

  expect(lines.filter(line => line.startsWith('cause_'))).toHaveLength(8)
  expect(cells(text, 'cause_2')).toBeDefined()
  expect(cells(text, 'cause_1')).toBeUndefined()
  // The two cheapest: 3 million tokens at 8 - 0.20.
  expect(cells(text, 'other')).toEqual(['other', '2', '3000000', '$23.40'])
  const totals = lines.filter(line => line.startsWith('total')).map(line => line.trim().split(/\s{2,}/))
  expect(totals[1]).toEqual(['total', '10', '55000000', '$429.00'])
  expect(totals[2]!.slice(0, 2)).toEqual(['total', '200'])
  expect(lines.length).toBeLessThanOrEqual(62)
})

test('stats: a totals file that cannot be read is counted out loud', async ($, on) => {
  const stand = fill(on)
  stand.put(totalsFile('bbbbbbbb-2'), '{broken')
  await startSession($, on)

  expect(await run($, '')).toContain('Totals files that could not be read, left out: 1')
  expect(await run($, 'full')).toContain('Totals files that could not be read, left out: 1')
})

test('stats: a bad argument prints the usage, an empty data folder says that counting starts', async ($, on) => {
  const stand = engine(on)
  await startSession($, on)

  for (const args of ['abc', '0', '181', 'full x', '7 full', 'full 7 7']) expect(await run($, args)).toContain('Usage: /ctx-stats [full] [days], 1 to 180 days')
  expect(await run($, '')).toBe('Context mod: no data for the last 7 days, counting starts now.')
  expect(await run($, 'full 1')).toBe('Context mod: no data for the last 1 day, counting starts now.')
  expect(stand.reads).toEqual([])
})

test('stats: the window counts calendar days, also across a change of the clocks', () => {
  // 9 March 2026 follows the 23-hour day of the United States: 24 hours back from 00:30 is still the 7th there.
  const start = getWindowStart(new Date(2026, 2, 9, 0, 30).getTime(), 2)

  expect(getDayKey(start)).toBe('2026-03-08')
  expect(getDayKey(getWindowStart(new Date(2026, 2, 1, 23, 30).getTime(), 1))).toBe('2026-03-01')
  expect(getDayKey(getWindowStart(new Date(2026, 2, 1, 0, 30).getTime(), 2))).toBe('2026-02-28')
})

test('stats: the price follows the model', () => {
  const inputCents = (model: string) => getPrice(model)?.input

  expect(['claude-opus-5-5', 'claude-opus-5-6-20261001', 'claude-sonnet-5-5[1m]', 'claude-sonnet-5-6'].map(inputCents)).toEqual([400, 400, 200, 200])
  expect(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5', 'claude-opus-5-20261001', 'claude-opus-4-8', 'claude-opus-4-6'].map(inputCents)).toEqual([800, 1000, 500, 500, 500, 500])
  expect(['claude-opus-5-7', 'claude-sonnet-5', 'claude-fable-5', 'claude-haiku-5-5', 'claude-opus-4-1', ''].map(inputCents)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
})
