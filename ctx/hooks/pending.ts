import type { EngineInterface, SessionMessage } from 'claude-code'
import { getBlocks, getRowType, parseRow } from './replay'
import { scanTranscriptLines, type TranscriptFile } from './transcript'

// The last reply stands at the end of the transcript, and a hook's CPU budget does not allow a scan of all of it.
const TAIL_BYTES = 16 * 1024 * 1024

// The calls of the last reply of the main conversation. A message has no reply id, the transcript row does.
export async function readLastReplyCalls($: EngineInterface, file: TranscriptFile): Promise<Set<string>> {
  const lines: string[] = []
  const visit = (line: string): boolean => {
    if (getRowType(line) === 'assistant') lines.push(line)

    return false
  }
  await scanTranscriptLines($, file, visit, Math.max(0, file.size - TAIL_BYTES))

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
