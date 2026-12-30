import type { EngineInterface, PromptCacheMissCause } from 'claude-code'
import { getPluginDataDirectory, logDebug } from './data'
import type { KindChars } from './steps'

const LEDGER_DIRECTORY = 'ledger'
// The folder of totals.ts, pruned here with the ledger.
export const TOTALS_DIRECTORY = 'totals'
const TOTALS_PATTERN = /^[^/]+\.json$/
const FILE_PATTERN = /^[^/]+\.jsonl$/
// `<session>.jsonl` and its parts `<session>.2.jsonl`, ...
const PART_SUFFIX = /(\.\d+)?\.jsonl$/
// The engine rejects a write over 4 MiB, so a session's ledger continues in a new part before it gets near that.
const PART_BYTES = 3 * 1024 * 1024
export const RETENTION_DAYS = 180
const RETENTION_MILLISECONDS = RETENTION_DAYS * 24 * 60 * 60 * 1000

export type ForkUsage = { input: number; cacheRead: number; cacheWrite: number; output: number }
// `core-skip`: the history went to core and core answered with a skip. `no-candidates`: nothing to cut or hide, the history
// went to core unchanged. `skip`: nothing was compacted at all.
export type CompactionOutcome = 'stands' | 'core' | 'core-skip' | 'kept-all' | 'no-candidates' | 'skip' | `fallback:${string}`
export type CompactionTrigger = 'manual' | 'auto' | 'precompute' | 'plugin' | 'own'

// One line per event: numbers and closed names only, never model or tool text.
export type LedgerFields =
  | {
      event: 'compaction'
      transcriptPath: string
      trigger: CompactionTrigger
      outcome: CompactionOutcome
      // True only when core installed a summary of the history (never on a precompute, which installs nothing).
      isSummarized: boolean
      // The units the model could act on; the outputs stubbed; the characters the edit removed, net of what it added.
      offered: number
      hidden: number
      savedChars: number
      // Lines of earlier versions lack some or all of these.
      cuts: number
      cutSteps: number
      cutReports: number
      noteChars: number
      // Cuts of the reply that could not be applied, whatever the outcome.
      droppedCuts: number
      contextTokens?: number
      window?: number
      fork?: ForkUsage
      forkMilliseconds?: number
      // Cuts the reply proposed.
      proposedCuts?: number
      // The last request's read and write before it, and the seconds since that request.
      sizeBefore?: number
      idleSeconds?: number
      charsBefore?: KindChars
      charsAfter?: KindChars
    }
  // The first request after the compaction of that timestamp.
  | { event: 'after'; compactionAt: string; read: number; write: number; seconds: number; isCold: boolean }
  // `compactionAt`: the compaction that left the note or the stub, when known.
  | { event: 'recall'; returnedChars: number; compactionAt?: string }
  | { event: 'hide' }
  // A request whose cache read fell well below the previous one; `causes` are the engine's.
  | { event: 'cache-miss'; causes: PromptCacheMissCause[]; cacheRead: number; cacheWrite: number; previousTokens?: number; model: string; idleSeconds?: number }

export type LedgerEvent = LedgerFields & { timestamp: string; sessionId: string }
// Fields collected for a later write, with the time they happened.
export type TimedFields = { timestamp: string; fields: LedgerFields }

export function getSessionName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
}

// Part one is `<session>.jsonl`, the next ones `<session>.2.jsonl`, `<session>.3.jsonl`, and so on.
function getLedgerPath(dataDirectory: string, sessionId: string, part: number): string {
  return `${dataDirectory}/${LEDGER_DIRECTORY}/${getSessionName(sessionId)}${part === 1 ? '' : `.${part}`}.jsonl`
}

// $.fs has no append: the last part of the session's ledger is read and written whole. The file belongs to this
// session, a session is one process, and writes run one after another (below), so nothing else changes it between
// the read and the write. A line that would take the part over its size opens the next part.
async function appendLine($: EngineInterface, dataDirectory: string, sessionId: string, line: string): Promise<void> {
  let part = 1
  while (await $.fs.exists(getLedgerPath(dataDirectory, sessionId, part + 1))) part++

  let path = getLedgerPath(dataDirectory, sessionId, part)
  let text = ''
  if (await $.fs.exists(path)) {
    const { size } = await $.fs.stat(path)
    if (size + new TextEncoder().encode(line).length + 2 > PART_BYTES) {
      path = getLedgerPath(dataDirectory, sessionId, part + 1)
    } else {
      text = await $.fs.read(path)
    }
  }

  await $.fs.write(path, `${text === '' || text.endsWith('\n') ? text : `${text}\n`}${line}\n`)
}

let pendingWrites: Promise<void> = Promise.resolve()

// A ledger failure never reaches the caller: it is one debug line. Writes of this process queue up in order.
function queueWrite($: EngineInterface, work: () => Promise<void>): Promise<void> {
  pendingWrites = pendingWrites.then(async () => {
    try {
      await work()
    } catch (error) {
      logDebug($, `the ledger line was not written (${String(error).slice(0, 120)})`)
    }
  })

  return pendingWrites
}

export function recordEvent($: EngineInterface, fields: LedgerFields, timestamp?: string): Promise<void> {
  return queueWrite($, async () => {
    const dataDirectory = await getPluginDataDirectory($)
    const sessionId = await $.session.id()
    const event: LedgerEvent = { timestamp: timestamp ?? new Date().toISOString(), sessionId, ...fields }
    await appendLine($, dataDirectory, sessionId, JSON.stringify(event))
  })
}

// Several lines of one session in one write.
export function recordEvents($: EngineInterface, sessionId: string, entries: readonly TimedFields[]): Promise<void> {
  return queueWrite($, async () => {
    const lines = entries.map(({ timestamp, fields }) => JSON.stringify({ timestamp, sessionId, ...fields }))
    await appendLine($, await getPluginDataDirectory($), sessionId, lines.join('\n'))
  })
}

// Best effort, at session start: session files untouched for the retention time go, ledger and totals alike.
export async function pruneLedger($: EngineInterface): Promise<void> {
  try {
    const dataDirectory = await getPluginDataDirectory($)
    const oldestTime = Date.now() - RETENTION_MILLISECONDS
    for (const [folder, pattern] of [[LEDGER_DIRECTORY, FILE_PATTERN], [TOTALS_DIRECTORY, TOTALS_PATTERN]] as const) {
      const directory = `${dataDirectory}/${folder}`
      for (const entry of await $.fs.list(directory).catch(() => [])) {
        if (entry.kind !== 'file' || !pattern.test(entry.name) || entry.mtimeMs >= oldestTime) continue
        // A session that came back to life since the listing keeps its file: the file is judged again at the moment of removal.
        const path = `${directory}/${entry.name}`
        const current = await $.fs.stat(path).catch(() => undefined)
        if (current === undefined || current.version === undefined || current.mtimeMs !== entry.mtimeMs || current.mtimeMs >= oldestTime) continue
        // Best effort: `ifVersion` guards against a write before this check, not against a plain write between the check and the unlink.
        await $.fs.remove(path, { ifVersion: current.version }).catch(() => undefined)
      }
    }
  } catch (error) {
    logDebug($, `the old ledger files were not pruned (${String(error).slice(0, 120)})`)
  }
}

function parseEvent(line: string): LedgerEvent | undefined {
  let row: Partial<LedgerEvent>
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  const isKnown = row?.event === 'compaction' || row?.event === 'recall' || row?.event === 'hide' || row?.event === 'cache-miss' || row?.event === 'after'

  return isKnown && typeof row.timestamp === 'string' && !Number.isNaN(Date.parse(row.timestamp)) && typeof row.sessionId === 'string' ? (row as LedgerEvent) : undefined
}

export function parseEvents(text: string): LedgerEvent[] {
  return text.split('\n').flatMap(line => parseEvent(line) ?? [])
}

// Every event of one session's ledger, all parts.
export async function readSessionLedger($: EngineInterface, sessionId: string): Promise<LedgerEvent[]> {
  const dataDirectory = await getPluginDataDirectory($)
  const events: LedgerEvent[] = []
  for (let part = 1; await $.fs.exists(getLedgerPath(dataDirectory, sessionId, part)); part++) {
    events.push(...parseEvents(await $.fs.read(getLedgerPath(dataDirectory, sessionId, part))))
  }

  return events
}

// The ledger files touched since `sinceTime`, by session name.
export async function listLedgerSessions($: EngineInterface, sinceTime: number): Promise<Map<string, string[]>> {
  const directory = `${await getPluginDataDirectory($)}/${LEDGER_DIRECTORY}`
  const sessions = new Map<string, string[]>()
  for (const entry of await $.fs.list(directory).catch(() => [])) {
    if (entry.kind !== 'file' || !FILE_PATTERN.test(entry.name) || entry.mtimeMs < sinceTime) continue
    const name = entry.name.replace(PART_SUFFIX, '')
    sessions.set(name, [...(sessions.get(name) ?? []), `${directory}/${entry.name}`])
  }

  return sessions
}
