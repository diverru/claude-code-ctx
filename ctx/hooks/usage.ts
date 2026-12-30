import type { EngineInterface, On, PromptCacheMissCause, TurnUsage } from 'claude-code'
import { logDebug } from './data'
import { type CompactionOutcome, type CompactionTrigger, type ForkUsage, type LedgerFields, recordEvents, type TimedFields } from './ledger'
import { CHARS_PER_TOKEN } from './limits'
import { type CompactionTotals, getDay, hasRow, type HistoryTokens, isStandingCompaction, type LastRequest, loadTotals, saveTotals, type SessionTotals, type Ttl, type WriteTokens } from './totals'

// A miss: the request read under this share of what the previous one had cached, wrote history again, and that was over the minimum.
const MISS_SHARE = 0.7
const MISS_MIN_TOKENS = 30000
// A shortened history (a rewind) reads less and writes next to nothing: a drop also writes this share of it again.
const MISS_REWRITTEN_SHARE = 0.1
const TTL_MILLISECONDS: Record<Ttl, number> = { '5m': 5 * 60 * 1000, '1h': 60 * 60 * 1000 }

type CompactionAccount = {
  trigger: CompactionTrigger
  outcome: CompactionOutcome
  isSummarized: boolean
  hidden: number
  savedChars: number
  cutSteps: number
  cutReports: number
  cuts: number
  fork?: ForkUsage
}

// When a compaction was accounted, and what the last request before it says about it.
export type CompactionMoment = { at: string; sizeBefore?: number; idleSeconds?: number }

type Request = { at: number; model: string; ttl: Ttl; cacheRead: number; cacheWrite: number; writes: WriteTokens }

// The totals of the session the process is in, and what of it is not on disk yet.
let session: SessionTotals | undefined
let isUnsaved = false
let pendingLines: TimedFields[] = []
let queue: Promise<void> = Promise.resolve()

// Accounting runs one piece after another, and a failure of it never reaches the turn or the compaction.
function account($: EngineInterface, work: () => Promise<void>): Promise<void> {
  queue = queue.then(async () => {
    try {
      await work()
    } catch (error) {
      logDebug($, `the cache accounting failed (${String(error).slice(0, 120)})`)
    }
  })

  return queue
}

// Read once per session of the process; a change of session writes the one left behind first.
async function openTotals($: EngineInterface): Promise<SessionTotals> {
  const sessionId = await $.session.id()
  if (session?.sessionId === sessionId) return session

  await writeOut($)
  session = await loadTotals($, sessionId)

  return session
}

async function writeOut($: EngineInterface): Promise<void> {
  if (session === undefined) return
  if (isUnsaved) {
    await saveTotals($, session)
    isUnsaved = false
  }
  if (pendingLines.length > 0) {
    const lines = pendingLines
    pendingLines = []
    await recordEvents($, session.sessionId, lines)
  }
}

// The lifetime comes with the usage; a write that named none has the cache's own.
function splitWrites(usage: TurnUsage, ttl: Ttl | undefined): WriteTokens {
  const total = usage.cache_creation_input_tokens
  const oneHour = usage.ephemeral_1h_input_tokens ?? (ttl === '1h' && usage.ephemeral_5m_input_tokens === undefined ? total : 0)

  return { write5m: total - oneHour, write1h: oneHour }
}

// Of what a request read and wrote, the part that is a history of this size: what it wrote beyond that is new. The
// one-hour writes count first.
function getPaid(request: Request, historyTokens: number): HistoryTokens {
  const read = Math.min(request.cacheRead, Math.max(0, historyTokens))
  const tokens = Math.min(request.cacheWrite, Math.max(0, historyTokens - read))
  const write1h = Math.min(tokens, request.writes.write1h)

  return { read, write5m: tokens - write1h, write1h }
}

function isCacheDrop(request: Request, last: LastRequest, rewritten: HistoryTokens): boolean {
  return request.cacheRead < last.tokens * MISS_SHARE && rewritten.write5m + rewritten.write1h >= last.tokens * MISS_REWRITTEN_SHARE
}

const countCondensed = (row: CompactionTotals): number => Math.round(row.savedChars / CHARS_PER_TOKEN)

// The row later requests still add to: the latest standing compaction.
const findOpenRow = (totals: SessionTotals): CompactionTotals | undefined => totals.compactions.findLast(row => row.isStanding && !row.isClosed && row.later !== undefined)

// Why the cache read fell. `held` is what the engine's `lastMissCauses` holds now: it is the cause of the latest miss
// the engine saw, not of this request, so what the mod can see for itself comes first.
function findCauses(request: Request, last: LastRequest, held: readonly PromptCacheMissCause[]): PromptCacheMissCause[] {
  if (request.model !== last.model) return ['model_changed']
  if (request.at - Math.max(last.at, last.warmAt ?? 0) > TTL_MILLISECONDS[last.ttl]) return [`ttl_expired_${last.ttl}`]
  if (last.isReplaced) return ['messages_rewritten']

  const isNew = held.join('+') !== last.causes.join('+')
  const causes = isNew ? held.filter(cause => !cause.startsWith('ttl_expired')) : []

  return causes.length === 0 ? ['unknown'] : causes
}

// The first request after a compaction loses the cache to the compaction itself. Any other loss would have come without
// it too, so the history counts as written again in the other two costs as well.
function isLostAnyway(causes: readonly PromptCacheMissCause[], isFirst: boolean): boolean {
  return causes.length > 0 && !(isFirst && causes.join('+') === 'messages_rewritten')
}

function addRequest(totals: SessionTotals, request: Request, usage: TurnUsage): void {
  const day = getDay(totals, request.at)
  const sums = (day.models[request.model] ??= { requests: 0, input: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0 })
  sums.requests += 1
  sums.input += usage.input_tokens
  sums.cacheRead += request.cacheRead
  sums.write5m += request.writes.write5m
  sums.write1h += request.writes.write1h
  sums.output += usage.output_tokens
}

function addMiss(totals: SessionTotals, request: Request, causes: PromptCacheMissCause[], last: LastRequest, rewritten: WriteTokens): void {
  const cause = causes.join('+')
  const day = getDay(totals, request.at)
  let sums = day.misses.find(miss => miss.cause === cause && miss.model === request.model)
  if (sums === undefined) {
    sums = { cause, model: request.model, count: 0, write5m: 0, write1h: 0 }
    day.misses.push(sums)
  }
  sums.count += 1
  sums.write5m += rewritten.write5m
  sums.write1h += rewritten.write1h

  const fields: LedgerFields = {
    event: 'cache-miss',
    causes,
    cacheRead: request.cacheRead,
    cacheWrite: request.cacheWrite,
    previousTokens: last.tokens,
    model: request.model,
    idleSeconds: Math.round((request.at - last.at) / 1000),
  }
  pendingLines.push({ timestamp: new Date(request.at).toISOString(), fields })
}

// One more request after a compaction, with what it paid for the history the compaction left.
function addFollowingRequest(row: CompactionTotals, request: Request, isCold: boolean): void {
  // The history the compaction left is what the first request after it carried: the condensed characters / 4 say far
  // less than that shrank by. Without it a history is at most the one before.
  const size = request.cacheRead + request.cacheWrite
  const paid = getPaid(request, Math.min(row.first?.size ?? size, row.sizeBefore ?? size))
  if (row.first === undefined) {
    row.first = { ...paid, model: request.model, ttl: request.ttl, isCold, size }
    const fields: LedgerFields = {
      event: 'after',
      compactionAt: row.at,
      read: request.cacheRead,
      write: request.cacheWrite,
      seconds: Math.round((request.at - Date.parse(row.at)) / 1000),
      isCold,
    }
    pendingLines.push({ timestamp: new Date(request.at).toISOString(), fields })

    return
  }

  const sums = (row.later![request.model] ??= { requests: 0, cold: [], read: 0, write5m: 0, write1h: 0 })
  sums.requests += 1
  if (isCold) sums.cold.push([request.cacheRead, request.ttl])
  sums.read += paid.read
  sums.write5m += paid.write5m
  sums.write1h += paid.write1h
}

function accountRequest($: EngineInterface, usage: TurnUsage, at: number): Promise<void> {
  return account($, async () => {
    const totals = await openTotals($)
    const cache = (await $.session.usage()).promptCache
    const writes = splitWrites(usage, cache?.ttl)
    const request: Request = {
      at,
      model: usage.model,
      ttl: cache?.ttl ?? (writes.write1h > 0 ? '1h' : '5m'),
      cacheRead: usage.cache_read_input_tokens,
      cacheWrite: usage.cache_creation_input_tokens,
      writes,
    }
    const held = cache?.lastMissCauses ?? []
    const { last } = totals
    const open = findOpenRow(totals)
    // The first request after it has less history to write again.
    const condensed = open !== undefined && open.first === undefined ? countCondensed(open) : 0

    addRequest(totals, request, usage)
    let isCold = false
    if (last !== undefined) {
      const rewritten = getPaid(request, last.tokens - condensed)
      const causes = isCacheDrop(request, last, rewritten) ? findCauses(request, last, held) : []
      // The time since the last request counts even when this one hit the cache: an idle compaction's own request
      // kept it warm, and without the compaction nothing would have.
      isCold = request.at - last.at > TTL_MILLISECONDS[last.ttl] || isLostAnyway(causes, open?.first === undefined)
      if (causes.length > 0 && last.tokens > MISS_MIN_TOKENS) addMiss(totals, request, causes, last, rewritten)
    }
    if (open !== undefined) addFollowingRequest(open, request, isCold)

    totals.last = { tokens: request.cacheRead + request.cacheWrite, at, model: request.model, ttl: request.ttl, causes: held }
    isUnsaved = true
  })
}

const addForks = (first: ForkUsage, second: ForkUsage): ForkUsage => ({
  input: first.input + second.input,
  cacheRead: first.cacheRead + second.cacheRead,
  cacheWrite: first.cacheWrite + second.cacheWrite,
  output: first.output + second.output,
})

// Two compactions with no request between them are one: the history before the first, everything both condensed. The
// first one's fork says what the cache still held: the second one's read what the first had just written.
function foldRow(earlier: CompactionTotals, row: CompactionTotals): CompactionTotals {
  return {
    ...row,
    sizeBefore: earlier.sizeBefore,
    isLate: earlier.isLate,
    forkRead: earlier.forkRead,
    hidden: earlier.hidden + row.hidden,
    savedChars: earlier.savedChars + row.savedChars,
    cutSteps: (earlier.cutSteps ?? 0) + (row.cutSteps ?? 0),
    cutReports: (earlier.cutReports ?? 0) + (row.cutReports ?? 0),
    cuts: (earlier.cuts ?? 0) + (row.cuts ?? 0),
    fork: earlier.fork === undefined || row.fork === undefined ? undefined : addForks(earlier.fork, row.fork),
    ids: [...(earlier.ids ?? []), ...(row.ids ?? [])],
  }
}

// Call before the compaction's ledger line is written: a session without totals starts from its ledger.
// `forkedAt`: when its fork started, which decides whether the cache had expired; `at` is when it was done.
export async function accountCompaction($: EngineInterface, compaction: CompactionAccount, ids: string[] = [], forkedAt?: number): Promise<CompactionMoment> {
  const moment: CompactionMoment = { at: new Date().toISOString() }
  await account($, async () => {
    const totals = await openTotals($)
    const { last } = totals
    const { fork, trigger } = compaction
    const isStanding = isStandingCompaction(compaction)
    const open = findOpenRow(totals)
    const waiting = isStanding && open !== undefined && open.first === undefined ? open : undefined
    // After a replaced history the last request says nothing about the size, unless this folds into the row that has it.
    const sizeBefore = waiting !== undefined ? waiting.sizeBefore : last?.isReplaced ? undefined : last?.tokens
    const idle = last === undefined ? undefined : (forkedAt ?? Date.parse(moment.at)) - last.at
    moment.sizeBefore = sizeBefore
    moment.idleSeconds = idle === undefined ? undefined : Math.round(idle / 1000)

    if (isStanding || compaction.isSummarized) for (const row of totals.compactions) row.isClosed = true
    if (hasRow(compaction)) {
      const row: CompactionTotals = {
        at: moment.at,
        isStanding,
        isClosed: !isStanding,
        hidden: compaction.hidden,
        savedChars: compaction.savedChars,
        trigger,
        cutSteps: compaction.cutSteps,
        cutReports: compaction.cutReports,
        cuts: compaction.cuts,
        fork,
        // The fork runs on the model and the cache lifetime of the last request; without one its cost is unknown.
        forkModel: last?.model,
        forkTtl: last?.ttl,
        sizeBefore,
        isLate: last !== undefined && idle! > TTL_MILLISECONDS[last.ttl] ? true : undefined,
        forkRead: fork?.cacheRead,
        later: {},
        ids,
      }
      if (waiting === undefined) totals.compactions.push(row)
      else totals.compactions.splice(totals.compactions.indexOf(waiting), 1, foldRow(waiting, row))
    }
    if (last !== undefined) {
      if (isStanding || compaction.isSummarized) last.isReplaced = true
      if (fork !== undefined || compaction.isSummarized) last.warmAt = Date.now()
    }
    // A compaction may run between turns, so it is written at once.
    await saveTotals($, totals)
    isUnsaved = false
  })

  return moment
}

// Returns the time of the compaction that left what was recalled, when one is known.
export async function accountRecall($: EngineInterface, returnedChars: number, id: string): Promise<string | undefined> {
  let compactionAt: string | undefined
  await account($, async () => {
    const totals = await openTotals($)
    const day = getDay(totals, Date.now())
    day.recalls += 1
    day.recallChars += returnedChars
    // A precompute, which installs nothing, can have the ids of an installed note.
    compactionAt = totals.compactions.findLast(row => row.isStanding && row.ids?.includes(id))?.at
    isUnsaved = true
  })

  return compactionAt
}

export function endAccountingSession($: EngineInterface): Promise<void> {
  return account($, () => writeOut($))
}

export function registerAccounting(on: On): void {
  // Only the main conversation: a subagent or a fork has `agentId`.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    const at = Date.now()
    const result = yield* next(e)
    if (result.usage !== null) await accountRequest($, result.usage, at)

    return result
  })

  // Raised for an interrupted or failed turn too, so a turn cut short still writes what it had.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) await account($, () => writeOut($))

    return result
  }).catch(($, e, next) => next(e))
}
