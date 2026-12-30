import type { EngineInterface, SessionMessage } from 'claude-code'
import { getBlocks, getBlockText, getRowType, parseRow, type Row } from './replay'
import { scanTranscriptLines, type TranscriptFile } from './transcript'

// A hook's CPU budget does not allow a scan of the whole transcript. The last reply stands at its end, but a queued
// message the history still holds was seen almost 30 MiB before it.
const TAIL_BYTES = 32 * 1024 * 1024
// Marks that only say which lines to parse: the parsed row's own type decides.
const QUEUED_MARK = '"type":"queued_command"'
const BOUNDARY_MARK = '"subtype":"compact_boundary"'

// A message that reached the model while it worked: the compaction hook is not shown it, and the engine keeps it only
// with the row before it. `anchor`: the tool result of the main conversation it was written behind, meta rows aside.
export type Queued = { anchor: string; text: string }
export type Tail = { lastCalls: Set<string>; queued: Queued[] }

// The last tool result before the end of these user rows, unless a later row carries what follows it: a user row of
// the main conversation that is neither a result nor a meta row stays in the history with the message behind it.
function readAnchor(userLines: readonly string[]): string | undefined {
  for (let index = userLines.length - 1; index >= 0; index--) {
    const row = parseRow(userLines[index]!)
    if (row?.type !== 'user') continue
    const result = getBlocks(row).findLast(block => block.type === 'tool_result')
    if (result !== undefined) return result.tool_use_id
    if (row.isMeta !== true) return undefined
  }

  return undefined
}

function readQueued(row: Row, userLines: readonly string[]): Queued | undefined {
  const text = getBlockText({ content: row.attachment?.prompt })
  if (text === '') return undefined
  const anchor = readAnchor(userLines)

  return anchor === undefined ? undefined : { anchor, text }
}

// The calls of the last reply (a message has no reply id, the transcript row does), from assistant rows.
function collectLastCalls(lines: string[]): Set<string> {
  const calls = new Set<string>()
  let replyId: string | undefined
  for (const line of lines.reverse()) {
    const row = parseRow(line)
    if (row?.type !== 'assistant') continue
    if (replyId !== undefined && row.message?.id !== replyId) break
    for (const block of getBlocks(row)) {
      if (block.type === 'tool_use' && block.id !== undefined) calls.add(block.id)
    }
    replyId = row.message?.id
    if (replyId === undefined) break
  }

  return calls
}

// What the end of the main conversation's transcript tells that its messages do not.
export async function readTail($: EngineInterface, file: TranscriptFile): Promise<Tail> {
  const replyLines: string[] = []
  const queued: Queued[] = []
  // Parsed from the end only when a queued message follows.
  const userLines: string[] = []
  const visit = (line: string): boolean => {
    if (line.includes(QUEUED_MARK) || line.includes(BOUNDARY_MARK)) {
      const row = parseRow(line)
      // The history starts anew here: what the mod's compaction keeps is written again after this row. Claude's own may
      // keep a segment before it, which then counts as gone.
      if (row?.type === 'system' && row.subtype === 'compact_boundary') {
        queued.length = 0
        userLines.length = 0
      }
      if (row?.type === 'attachment' && row.attachment?.type === 'queued_command') {
        const message = readQueued(row, userLines)
        if (message !== undefined) queued.push(message)
      }
    }
    const type = getRowType(line)
    if (type === 'assistant') replyLines.push(line)
    else if (type === 'user') userLines.push(line)

    return false
  }
  await scanTranscriptLines($, file, visit, Math.max(0, file.size - TAIL_BYTES))

  return { lastCalls: collectLastCalls(replyLines), queued }
}

// The first of the assistant rows that stand directly together with the row at `index`.
function getRunStart(messages: readonly SessionMessage[], index: number): number {
  let start = index
  while (start > 0 && messages[start - 1]?.role === 'assistant') start--

  return start
}

// The first row of the last response, or -1 when there is none: the fork has seen no row from it on. Results come back
// between the rows of one streamed response, so its calls say where it began. The transcript may lag behind the
// messages, so no start is taken that would part a call from its result.
export function getPendingStart(messages: readonly SessionMessage[], lastCalls: ReadonlySet<string>): number {
  const held = messages.findIndex(message => message.toolUses.some(use => lastCalls.has(use.tool_use_id)))
  const index = held < 0 ? messages.findLastIndex(message => message.role === 'assistant') : held
  if (index < 0) return -1

  let start = getRunStart(messages, index)
  for (;;) {
    const answered = new Set(messages.slice(start).flatMap(message => message.toolResults ?? []).map(result => result.tool_use_id))
    const parted = messages.slice(0, start).findIndex(message => message.toolUses.some(use => answered.has(use.tool_use_id)))
    if (parted < 0) return start
    start = getRunStart(messages, parted)
  }
}
