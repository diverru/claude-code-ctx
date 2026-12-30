import type { EngineInterface } from 'claude-code'
import { getPluginDataDirectory } from './data'
import { type CompactionOutcome, type CompactionTrigger, type ForkUsage, getSessionName, type LedgerEvent, readSessionLedger, TOTALS_DIRECTORY } from './ledger'

// The running totals of one session: raw token counts, so a changed price factor needs no recount.

export type Ttl = '5m' | '1h'
// Cache writes by the lifetime they were given.
export type WriteTokens = { write5m: number; write1h: number }
export type ModelTotals = WriteTokens & { requests: number; input: number; cacheRead: number; output: number }
// `cause`: the causes of one miss joined with '+', or 'unknown'. The write counts are the tokens written again.
type MissTotals = WriteTokens & { cause: string; model: string; count: number }
type DayTotals = { models: Record<string, ModelTotals>; misses: MissTotals[]; recalls: number; recallChars: number }

// History tokens by how a request paid for them.
export type HistoryTokens = WriteTokens & { read: number }
export type FirstRequest = HistoryTokens & { model: string; ttl: Ttl; isCold: boolean; size: number }
// The later requests one model answered: how many, and of each that found the cache cold, what it still read and the
// lifetime it wrote.
export type FollowingTotals = HistoryTokens & { requests: number; cold: [read: number, ttl: Ttl][] }

export type CompactionTotals = {
  at: string
  // The edited history was installed: only then is there something to compare.
  isStanding: boolean
  // Another compaction replaced the history since, or nothing was installed: the row changes no more.
  isClosed: boolean
  hidden: number
  savedChars: number
  trigger?: CompactionTrigger
  // A compaction recorded by an earlier version lacks some of what is optional here.
  cutSteps?: number
  cutReports?: number
  cuts?: number
  fork?: ForkUsage
  forkModel?: string
  forkTtl?: Ttl
  // What the last request before it read and wrote: the history it was made over.
  sizeBefore?: number
  // The cache lifetime had passed since that request: a summary call would have written the history, all but what the
  // fork still read from the cache.
  isLate?: true
  forkRead?: number
  first?: FirstRequest
  // By model. Rows of 0.4.0 have none and are not counted.
  later?: Record<string, FollowingTotals>
  // What recall can be asked for of it: its note ids and hidden output ids.
  ids?: string[]
}

// The last main-conversation request, kept so a resumed process or a reloaded mod has a previous one.
export type LastRequest = {
  // What it read and wrote: the history the cache held after it.
  tokens: number
  at: number
  model: string
  ttl: Ttl
  // What the engine's `lastMissCauses` held after it: the field stays until the next miss the engine sees.
  causes: string[]
  // Since it: a compaction replaced the history, and a compaction's own request read the cache again.
  isReplaced?: true
  warmAt?: number
}

export type SessionTotals = { sessionId: string; days: Record<string, DayTotals>; compactions: CompactionTotals[]; last?: LastRequest }

type Compaction = Extract<LedgerEvent, { event: 'compaction' }>
type CompactionFacts = { outcome: CompactionOutcome; trigger: CompactionTrigger; fork?: ForkUsage }

// The edited history was installed. A compaction has a row when it was, or when its fork cost something.
export const isStandingCompaction = ({ outcome, trigger }: CompactionFacts): boolean => outcome === 'stands' && trigger !== 'precompute'
export const hasRow = (compaction: CompactionFacts): boolean => isStandingCompaction(compaction) || compaction.fork !== undefined

// The local calendar day, as YYYY-MM-DD.
export function getDayKey(time: number): string {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, '0')

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// The local midnight that opens a window of `days` calendar days ending today: a day is not always 24 hours.
export function getWindowStart(now: number, days: number): number {
  const date = new Date(now)

  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1)).getTime()
}

export function getDay(totals: SessionTotals, time: number): DayTotals {
  const key = getDayKey(time)

  return (totals.days[key] ??= { models: {}, misses: [], recalls: 0, recallChars: 0 })
}

export const createTotals = (sessionId: string): SessionTotals => ({ sessionId, days: {}, compactions: [] })

// What the ledger of a session holds from before its totals file: compactions without a gain, and recalls.
export function addLedgerEvents(totals: SessionTotals, events: readonly LedgerEvent[]): void {
  for (const event of events) {
    if (event.event === 'recall') {
      const day = getDay(totals, Date.parse(event.timestamp))
      day.recalls += 1
      day.recallChars += event.returnedChars
    } else if (event.event === 'compaction' && hasRow(event)) {
      totals.compactions.push(toLedgerRow(event))
    }
  }
}

function toLedgerRow(event: Compaction): CompactionTotals {
  return {
    at: event.timestamp,
    isStanding: isStandingCompaction(event),
    isClosed: true,
    hidden: event.hidden,
    savedChars: event.savedChars,
    trigger: event.trigger,
    cutSteps: event.cutSteps,
    cutReports: event.cutReports,
    cuts: event.cuts,
    fork: event.fork,
  }
}

export function parseTotals(text: string): SessionTotals {
  const totals = JSON.parse(text) as SessionTotals
  if (typeof totals?.sessionId !== 'string' || typeof totals.days !== 'object' || totals.days === null || !Array.isArray(totals.compactions)) {
    throw new Error('the totals file has another shape')
  }

  return totals
}

async function getTotalsPath($: EngineInterface, sessionId: string): Promise<string> {
  return `${await getPluginDataDirectory($)}/${TOTALS_DIRECTORY}/${getSessionName(sessionId)}.json`
}

// A file that is there but cannot be read throws, so it is never written over. A session without one starts from its ledger.
export async function loadTotals($: EngineInterface, sessionId: string): Promise<SessionTotals> {
  const path = await getTotalsPath($, sessionId)
  if (await $.fs.exists(path)) return parseTotals(await $.fs.read(path))

  const totals = createTotals(sessionId)
  addLedgerEvents(totals, await readSessionLedger($, sessionId))

  return totals
}

export async function saveTotals($: EngineInterface, totals: SessionTotals): Promise<void> {
  await $.fs.write(await getTotalsPath($, totals.sessionId), JSON.stringify(totals))
}
