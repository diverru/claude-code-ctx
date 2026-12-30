import type { EngineInterface, On, PromptCacheMissCause } from 'claude-code'
import { CLAUDE_HISTORY_TOKENS, type Costs, evaluateCompaction, getForkCost, getPrice, getRequestsCost, getRewriteCost } from './cost'
import { getPluginDataDirectory } from './data'
import { type CompactionTrigger, type LedgerEvent, listLedgerSessions, parseEvents, RETENTION_DAYS, TOTALS_DIRECTORY } from './ledger'
import { CHARS_PER_TOKEN } from './limits'
import { addLedgerEvents, type CompactionTotals, createTotals, getDayKey, getWindowStart, parseTotals, type SessionTotals } from './totals'

const DEFAULT_DAYS = 7
// The bounds keep the full output about 60 lines long whatever the period; the totals cover all of it.
const MAX_COMPACTION_ROWS = 15
const MAX_DAY_ROWS = 14
const MAX_CAUSE_ROWS = 8
export const STATS_DESCRIPTION = `Shows, over all sessions of all accounts on this install, what the context mod's compactions cost against Claude's own and against none, in dollars, for the last days (default ${DEFAULT_DAYS}, at most ${RETENTION_DAYS}); "full" shows the tables.`
export const STATS_ARGUMENTS = '[full] [days]'
const UNKNOWN = 'unknown'
// A rewrite of history is what a compaction does, not a cache that went cold.
const REWRITE_CAUSE = 'messages_rewritten'
const COMPACTION_COLUMNS = ['session', 'when', 'by', 'steps', 'reports', 'notes', 'hidden', 'saved', 'before', 'after', 'requests', 'fork_new', 'fork_cached', 'with_mod', 'claude', 'none']
const BREAK_COLUMNS = ['cause', 'count', 'tokens_rewritten', 'cost']
const DAY_COLUMNS = ['day', 'requests', 'read', 'written', 'output', 'cost', 'breaks_share']
// Who started a compaction, as the table names it and as the summary words it.
const STARTER_WORDS = { auto: 'automatic', hand: 'by hand', agent: 'by the agent', [UNKNOWN]: UNKNOWN }
const TRIGGER_STARTERS: Record<CompactionTrigger, keyof typeof STARTER_WORDS> = { auto: 'auto', manual: 'hand', own: 'agent', plugin: 'auto', precompute: 'auto' }
// What the size after a compaction and its three costs show when no request came after it.
const NO_REQUEST = '-'
const NO_COSTS = [NO_REQUEST, NO_REQUEST, NO_REQUEST]
const ASSUMPTIONS = [
  `Dollars at API prices. claude: Claude Code's own compaction as measured (${CLAUDE_HISTORY_TOKENS / 1000}k tokens after it);`,
  'none: the size before carried on. All three for the same requests at the same times.',
]

const CAUSE_WORDS: Record<PromptCacheMissCause, string> = {
  system_prompt_changed: 'system prompt changed',
  tools_changed: 'tools changed',
  model_changed: 'model changed',
  fast_mode_changed: 'fast mode changed',
  cache_scope_or_ttl_changed: 'cache scope or lifetime changed',
  betas_changed: 'API betas changed',
  effort_changed: 'effort changed',
  thinking_mode_changed: 'thinking mode changed',
  thinking_display_changed: 'thinking display changed',
  auto_mode_changed: 'auto mode changed',
  overage_changed: 'overage state changed',
  extra_body_changed: 'extra request body changed',
  defer_loading_changed: 'tool deferral changed',
  messages_rewritten: 'history condensed or compacted',
  ttl_expired_5m: 'pause over 5 minutes',
  ttl_expired_1h: 'pause over an hour',
  likely_server_side: 'likely server side',
  unknown: UNKNOWN,
}

type Command = { isFull: boolean; days: number }

function parseArguments(args: string): Command | undefined {
  const words = args.trim().split(/\s+/).filter(word => word !== '')
  const isFull = words[0] === 'full'
  const rest = isFull ? words.slice(1) : words
  if (rest.length === 0) return { isFull, days: DEFAULT_DAYS }
  const days = rest.length === 1 && /^\d+$/.test(rest[0]!) ? Number(rest[0]) : 0

  return days >= 1 && days <= RETENTION_DAYS ? { isFull, days } : undefined
}

type CompactionEvent = Extract<LedgerEvent, { event: 'compaction' }>

// The totals files touched in the window and the compaction events of the ledgers touched in it. A session without a
// totals file (recorded before them) comes from its ledger.
async function readSessions($: EngineInterface, sinceTime: number): Promise<{ sessions: SessionTotals[]; events: CompactionEvent[]; unreadable: number }> {
  const directory = await getPluginDataDirectory($)
  const entries = (await $.fs.list(`${directory}/${TOTALS_DIRECTORY}`).catch(() => [])).filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
  const sessions: SessionTotals[] = []
  let unreadable = 0

  for (const entry of entries) {
    if (entry.mtimeMs < sinceTime) continue
    try {
      sessions.push(parseTotals(await $.fs.read(`${directory}/${TOTALS_DIRECTORY}/${entry.name}`)))
    } catch {
      unreadable += 1
    }
  }

  const covered = new Set(entries.map(entry => entry.name.slice(0, -'.json'.length)))
  const events: CompactionEvent[] = []
  for (const [name, paths] of await listLedgerSessions($, sinceTime)) {
    const ledger: LedgerEvent[] = []
    // A file another session removes meanwhile is skipped.
    for (const path of paths) ledger.push(...parseEvents(await $.fs.read(path).catch(() => '')))
    for (const event of ledger) if (event.event === 'compaction') events.push(event)
    if (covered.has(name)) continue
    const totals = createTotals(ledger[0]?.sessionId ?? name)
    addLedgerEvents(totals, ledger)
    sessions.push(totals)
  }

  return { sessions, events, unreadable }
}

type Entry = { sessionId: string; row: CompactionTotals; value: ReturnType<typeof evaluateCompaction> }
// `cost` and `breakCost` are absent while nothing priced went into them.
type CauseSums = { count: number; tokens: number; cost?: number }
type DaySums = { requests: number; read: number; written: number; output: number; cost?: number; breakCost?: number }
// What the window holds, for either output.
type Period = {
  compactions: Entry[]
  causes: Map<string, CauseSums>
  days: [string, DaySums][]
  // Sessions with a recorded request.
  sessionCount: number
  // Compactions that ended in Claude's own summary, and those that left the history as it was.
  summarizedCount: number
  uncompactedCount: number
  unpricedRequests: number
  recalls: number
  recallChars: number
  unreadable: number
}

const sumKnown = (values: (number | undefined)[]): number => values.reduce<number>((sum, value) => sum + (value ?? 0), 0)

// Nothing known is unknown, not zero.
function addKnown(...values: (number | undefined)[]): number | undefined {
  return values.every(value => value === undefined) ? undefined : sumKnown(values)
}

function addDays(period: Period, sessions: SessionTotals[], firstDay: string): void {
  const days = new Map<string, DaySums>()
  for (const session of sessions) {
    let hasRequests = false
    for (const [key, day] of Object.entries(session.days)) {
      if (key < firstDay) continue
      period.recalls += day.recalls
      period.recallChars += day.recallChars
      for (const miss of day.misses) {
        const sums = period.causes.get(miss.cause) ?? { count: 0, tokens: 0 }
        sums.count += miss.count
        sums.tokens += miss.write5m + miss.write1h
        sums.cost = addKnown(sums.cost, getRewriteCost(miss.model, miss))
        period.causes.set(miss.cause, sums)
      }
      if (Object.keys(day.models).length === 0) continue
      hasRequests = true
      const sums = days.get(key) ?? { requests: 0, read: 0, written: 0, output: 0 }
      for (const [model, totals] of Object.entries(day.models)) {
        sums.requests += totals.requests
        sums.read += totals.cacheRead
        sums.written += totals.write5m + totals.write1h
        sums.output += totals.output
        sums.cost = addKnown(sums.cost, getRequestsCost(model, totals))
        if (getPrice(model) === undefined) period.unpricedRequests += totals.requests
      }
      sums.breakCost = addKnown(sums.breakCost, ...day.misses.map(miss => getRewriteCost(miss.model, miss)))
      days.set(key, sums)
    }
    if (hasRequests) period.sessionCount += 1
  }
  period.days = [...days].sort(([first], [second]) => first.localeCompare(second))
}

async function readPeriod($: EngineInterface, days: number): Promise<Period> {
  const start = getWindowStart(Date.now(), days)
  const firstDay = getDayKey(start)
  const { sessions, events, unreadable } = await readSessions($, start)
  const compactions = sessions
    .flatMap(session => session.compactions.map(row => ({ sessionId: session.sessionId, row, value: evaluateCompaction(row) })))
    .filter(({ row }) => getDayKey(Date.parse(row.at)) >= firstDay)
    .sort((first, second) => Date.parse(first.row.at) - Date.parse(second.row.at))
  // A precompute installs nothing.
  const installing = events.filter(event => event.trigger !== 'precompute' && getDayKey(Date.parse(event.timestamp)) >= firstDay)
  const summarizedCount = installing.filter(event => event.isSummarized).length
  const uncompactedCount = installing.filter(event => !event.isSummarized && event.outcome !== 'stands').length
  const period: Period = { compactions, causes: new Map(), days: [], sessionCount: 0, summarizedCount, uncompactedCount, unpricedRequests: 0, recalls: 0, recallChars: 0, unreadable }
  addDays(period, sessions, firstDay)

  return period
}

// Under half a cent is not nothing.
function formatMoney(value: number | undefined): string {
  if (value === undefined) return UNKNOWN
  const sign = value < 0 ? '-' : ''
  const amount = Math.abs(value)

  return amount > 0 && amount < 0.005 ? `${sign}<$0.01` : `${sign}$${amount.toFixed(2)}`
}

const formatNumber = (value: number | undefined): string => (value === undefined ? UNKNOWN : String(Math.round(value)))
const formatCount = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`

function describeCause(cause: string): string {
  return cause
    .split('+')
    .map(part => CAUSE_WORDS[part as PromptCacheMissCause] ?? part)
    .join(' + ')
}

// Request tracking saw the compaction and no request after it: there is nothing to compare, whatever the price.
const isWaiting = ({ later, first }: CompactionTotals): boolean => later !== undefined && first === undefined

// What could not be read or priced, for either output.
function buildLeftOut(period: Period): string[] {
  const compactions = period.compactions.filter(({ row, value }) => value.isUnpriced && !isWaiting(row)).length
  const parts = [...(period.unpricedRequests > 0 ? [formatCount(period.unpricedRequests, 'request')] : []), ...(compactions > 0 ? [formatCount(compactions, 'compaction')] : [])]

  return [
    ...(parts.length > 0 ? [`No price for the model, left out: ${parts.join(', ')}`] : []),
    ...(period.unreadable > 0 ? [`Totals files that could not be read, left out: ${period.unreadable}`] : []),
  ]
}

// A row an earlier version saved may not say what started it.
const getStarter = ({ trigger }: CompactionTotals) => (trigger === undefined ? UNKNOWN : TRIGGER_STARTERS[trigger])
const getMean = (values: number[]): number => sumKnown(values) / values.length
const formatSize = (tokens: number): string => `${Math.round(tokens / 1000)}k`
const sumCosts = (values: Costs[]): Costs => ({ mod: sumKnown(values.map(costs => costs.mod)), claude: sumKnown(values.map(costs => costs.claude)), none: sumKnown(values.map(costs => costs.none)) })
// Spent on a fork whose edit was not installed: nothing to compare it with.
const listUninstalledForks = (period: Period): Entry[] => period.compactions.filter(({ row }) => !row.isStanding && row.fork !== undefined)

function describeUninstalledForks(entries: Entry[]): string {
  const costs = entries.flatMap(({ row }) => getForkCost(row) ?? [])
  const partly = costs.length < entries.length ? ` for ${costs.length} of them` : ''

  return `Forks that installed nothing: ${entries.length}${costs.length === 0 ? '' : `, ${formatMoney(sumKnown(costs))}${partly}`}`
}

function describeStarters(standing: Entry[]): string {
  if (standing.length === 0) return 'none'
  const starters = standing.map(({ row }) => getStarter(row))
  const parts = Object.entries(STARTER_WORDS).flatMap(([starter, words]) => {
    const count = starters.filter(one => one === starter).length

    return count === 0 ? [] : [`${count} ${words}`]
  })

  return `${standing.length} (${parts.join(', ')})`
}

function describeOtherOutcomes({ summarizedCount, uncompactedCount }: Period): string[] {
  const parts = [...(summarizedCount > 0 ? [`handed to Claude's own summary: ${summarizedCount}`] : []), ...(uncompactedCount > 0 ? [`nothing compacted: ${uncompactedCount}`] : [])]
  const line = parts.join(', ')

  return line === '' ? [] : [line[0]!.toUpperCase() + line.slice(1)]
}

// The standing compactions by what their costs allow: a request after one shows what it left, and only then is it compared.
function splitByCosts(standing: Entry[]) {
  const settled = standing.filter(({ row }) => !isWaiting(row))

  return {
    compared: settled.filter(({ value }) => value.costs !== undefined),
    waiting: standing.filter(({ row }) => isWaiting(row)),
    unrecorded: settled.filter(({ value }) => value.costs === undefined && !value.isUnpriced),
  }
}

// Two blocks: what was compacted, and what carrying the history cost since.
function buildCompactionSummary(period: Period): string[][] {
  const standing = period.compactions.filter(({ row }) => row.isStanding)
  const { compared, waiting, unrecorded } = splitByCosts(standing)
  const counts = [`Compactions by the mod: ${describeStarters(standing)}`, ...describeOtherOutcomes(period)]
  const carried: string[] = []

  if (compared.length > 0) {
    const before = getMean(compared.map(({ row }) => row.sizeBefore!))
    const after = getMean(compared.map(({ row }) => row.first!.size))
    counts.push(`Average size: ${formatSize(before)} -> ${formatSize(after)} tokens (Claude's own ends at about ${formatSize(CLAUDE_HISTORY_TOKENS)})`)
    const costs = sumCosts(compared.map(({ value }) => value.costs!))
    carried.push(
      `Condensing and carrying the history of ${compared.length} of them, up to the next compaction:`,
      `  ${formatMoney(costs.mod)} with the mod`,
      `  about ${formatMoney(costs.claude)} with Claude's own compaction, about ${formatMoney(costs.none)} with none`,
    )
  }
  if (waiting.length > 0) {
    const subject = waiting.length === 1 ? '1 has no request after it and is' : `${waiting.length} have no request after them and are`
    carried.push(`${subject} not compared`)
  }
  if (unrecorded.length > 0) {
    const isOne = unrecorded.length === 1
    const isOlder = unrecorded.every(({ row }) => row.later === undefined)
    const noun = isOlder ? (isOne ? 'older one has' : 'older ones have') : isOne ? 'compaction has' : 'compactions have'
    carried.push(`${unrecorded.length} ${noun} no cost recorded`)
  }
  const uninstalled = listUninstalledForks(period)
  if (uninstalled.length > 0) carried.push(describeUninstalledForks(uninstalled))

  return [counts, carried]
}

function buildSessionSummary(period: Period): string[] {
  if (period.sessionCount === 0) return []
  const cost = addKnown(...period.days.map(([, day]) => day.cost))

  return [`All main conversations: ${formatCount(period.sessionCount, 'session')}${cost === undefined ? '' : `, ${formatMoney(cost)}`}`]
}

function buildColdSummary(period: Period): string[] {
  const cold = [...period.causes].filter(([cause]) => cause !== REWRITE_CAUSE)
  if (cold.length === 0) return []

  const count = sumKnown(cold.map(([, sums]) => sums.count))
  const cost = addKnown(...cold.map(([, sums]) => sums.cost))
  const [cause] = cold.sort((first, second) => (second[1].cost ?? 0) - (first[1].cost ?? 0) || second[1].count - first[1].count)[0]!
  const mostly = cause.startsWith('ttl_expired') && !cause.includes('+') ? `mostly after a ${describeCause(cause)}` : `mostly: ${describeCause(cause)}`

  return [`Cache went cold ${formatCount(count, 'time')}${cost === undefined ? '' : `, cost ${formatMoney(cost)}`}, ${mostly}`]
}

const buildTitle = (days: number): string => `Context mod: all sessions of all accounts on this install, last ${formatCount(days, 'day')}`

function buildSummary(period: Period, days: number): string {
  const details = `Dollars at API prices, not a subscription bill. Details: /ctx-stats full${days === DEFAULT_DAYS ? '' : ` ${days}`}`
  const blocks = [buildSessionSummary(period), ...buildCompactionSummary(period), [...buildColdSummary(period), ...buildLeftOut(period), details]]

  return [buildTitle(days), ...blocks.filter(block => block.length > 0).map(block => block.join('\n'))].join('\n\n')
}

function formatTable(columns: string[], rows: string[][]): string {
  const widths = columns.map((name, index) => Math.max(name.length, ...rows.map(row => row[index]!.length)))

  return [columns, ...rows]
    .map(row => row.map((cell, index) => (index === 0 ? cell.padEnd(widths[index]!) : cell.padStart(widths[index]!))).join('  ').trimEnd())
    .join('\n')
}

function formatTime(time: string): string {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, '0')

  return `${getDayKey(date.getTime()).slice(5)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const getForkNew = (row: CompactionTotals): number => (row.fork === undefined ? 0 : row.fork.input + row.fork.cacheWrite + row.fork.output)
const countRequests = (row: CompactionTotals): string =>
  row.later === undefined ? UNKNOWN : String((row.first === undefined ? 0 : 1) + sumKnown(Object.values(row.later).map(sums => sums.requests)))
const formatCosts = (costs: Costs | undefined): string[] => [formatMoney(costs?.mod), formatMoney(costs?.claude), formatMoney(costs?.none)]

function buildCompactionSection(period: Period): string[] {
  const standing = period.compactions.filter(({ row }) => row.isStanding)
  const uninstalled = listUninstalledForks(period)
  const uninstalledLines = uninstalled.length === 0 ? [] : [`${describeUninstalledForks(uninstalled)}; not in the table.`]
  const otherLines = describeOtherOutcomes(period)
  if (standing.length === 0) return ['Compactions by the mod: none.', ...otherLines, ...uninstalledLines]

  const earlier = Math.max(0, standing.length - MAX_COMPACTION_ROWS)
  const { compared, waiting, unrecorded } = splitByCosts(standing)
  const rows = standing.slice(earlier).map(({ sessionId, row, value }) => [
    sessionId.slice(0, 8),
    formatTime(row.at),
    getStarter(row),
    formatNumber(row.cutSteps),
    String(row.cutReports ?? 0),
    formatNumber(row.cuts),
    String(row.hidden),
    formatNumber(row.savedChars / CHARS_PER_TOKEN),
    formatNumber(row.sizeBefore),
    isWaiting(row) ? NO_REQUEST : formatNumber(row.first?.size),
    countRequests(row),
    String(getForkNew(row)),
    String(row.fork?.cacheRead ?? 0),
    ...(isWaiting(row) ? NO_COSTS : formatCosts(value.costs)),
  ])

  const comparedCosts = compared.length === 0 ? undefined : sumCosts(compared.map(({ value }) => value.costs!))
  rows.push([
    'total',
    `${standing.length} stood`,
    '',
    String(sumKnown(standing.map(({ row }) => row.cutSteps))),
    String(sumKnown(standing.map(({ row }) => row.cutReports))),
    String(sumKnown(standing.map(({ row }) => row.cuts))),
    String(sumKnown(standing.map(({ row }) => row.hidden))),
    formatNumber(sumKnown(standing.map(({ row }) => row.savedChars)) / CHARS_PER_TOKEN),
    '',
    '',
    '',
    String(sumKnown(standing.map(({ row }) => getForkNew(row)))),
    String(sumKnown(standing.map(({ row }) => row.fork?.cacheRead))),
    ...(comparedCosts === undefined && waiting.length > 0 ? NO_COSTS : formatCosts(comparedCosts)),
  ])

  return [
    'Compactions (cost: the fork or summary call, then the history in each request up to the next compaction)',
    formatTable(COMPACTION_COLUMNS, rows),
    ...(earlier > 0 ? [`${earlier} earlier ones are in the total.`] : []),
    ...(waiting.length > 0 ? [`${NO_REQUEST} = no request after it; the total leaves it out.`] : []),
    ...(unrecorded.length > 0 || rows.some(row => row.includes(UNKNOWN)) ? ['unknown = not recorded or no price; the total leaves it out.'] : []),
    ...otherLines,
    ...uninstalledLines,
  ]
}

const formatCause = (name: string, sums: CauseSums): string[] => [name, String(sums.count), String(sums.tokens), formatMoney(sums.cost)]

function sumCauses(values: CauseSums[]): CauseSums {
  return { count: sumKnown(values.map(sums => sums.count)), tokens: sumKnown(values.map(sums => sums.tokens)), cost: addKnown(...values.map(sums => sums.cost)) }
}

function buildBreakSection(period: Period): string[] {
  if (period.causes.size === 0) return ['Cache breaks: none recorded.']

  const sorted = [...period.causes].sort((first, second) => (second[1].cost ?? 0) - (first[1].cost ?? 0))
  const rows = sorted.slice(0, MAX_CAUSE_ROWS).map(([cause, sums]) => formatCause(describeCause(cause), sums))
  const others = sorted.slice(MAX_CAUSE_ROWS).map(([, sums]) => sums)
  if (others.length > 0) rows.push(formatCause('other', sumCauses(others)))
  rows.push(formatCause('total', sumCauses([...period.causes.values()])))

  return ['Cache breaks by cause (cost = writing the tokens again instead of reading them)', formatTable(BREAK_COLUMNS, rows)]
}

function formatDay(name: string, sums: DaySums): string[] {
  const share = sums.cost === undefined || sums.cost === 0 ? UNKNOWN : `${Math.round((100 * (sums.breakCost ?? 0)) / sums.cost)}%`

  return [name, String(sums.requests), String(sums.read), String(sums.written), String(sums.output), formatMoney(sums.cost), share]
}

function buildDaySection(period: Period): string[] {
  if (period.days.length === 0) return ['Per day: no requests recorded.']

  const sums = period.days.map(([, day]) => day)
  const total: DaySums = {
    requests: sumKnown(sums.map(day => day.requests)),
    read: sumKnown(sums.map(day => day.read)),
    written: sumKnown(sums.map(day => day.written)),
    output: sumKnown(sums.map(day => day.output)),
    cost: addKnown(...sums.map(day => day.cost)),
    breakCost: addKnown(...sums.map(day => day.breakCost)),
  }
  const earlier = Math.max(0, period.days.length - MAX_DAY_ROWS)
  const rows = [...period.days.slice(earlier).map(([key, day]) => formatDay(key, day)), formatDay('total', total)]

  return ['Per day (all main conversations, cost at API prices)', formatTable(DAY_COLUMNS, rows), ...(earlier > 0 ? [`${earlier} earlier days are in the total.`] : [])]
}

function buildTables(period: Period, days: number): string {
  return [
    buildTitle(days),
    '',
    ...buildCompactionSection(period),
    `Recalls: ${period.recalls} (${period.recallChars} characters returned).`,
    '',
    ...buildBreakSection(period),
    '',
    ...buildDaySection(period),
    '',
    ...buildLeftOut(period),
    ...ASSUMPTIONS,
  ].join('\n')
}

async function buildStatsText($: EngineInterface, { isFull, days }: Command): Promise<string> {
  const period = await readPeriod($, days)
  if (period.compactions.length === 0 && period.days.length === 0 && period.unreadable === 0 && period.summarizedCount === 0 && period.uncompactedCount === 0) {
    return `Context mod: no data for the last ${formatCount(days, 'day')}, counting starts now.`
  }

  return isFull ? buildTables(period, days) : buildSummary(period, days)
}

export function registerStats(on: On): void {
  on('command.run', { command: 'ctx-stats' }, async ($, e) => {
    const command = parseArguments(e.args)
    if (command === undefined) {
      return { text: `Usage: /ctx-stats ${STATS_ARGUMENTS}, 1 to ${RETENTION_DAYS} days (the ledger keeps ${RETENTION_DAYS}), default ${DEFAULT_DAYS}.`, isTextDisplayOnly: true as const }
    }

    try {
      return { text: await buildStatsText($, command), isTextDisplayOnly: true as const }
    } catch (error) {
      return { text: `ctx-stats failed: ${String(error).slice(0, 200)}`, isTextDisplayOnly: true as const }
    }
  })
}
