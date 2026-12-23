import type { EngineInterface } from 'claude-code'
import { ANY_CONTEXT_LINE_PATTERN, getProfile } from './profiles'
import { scanTranscriptLines, type TranscriptFile } from './transcript'

// The conversation rows kept while the first call is looked for: its step's own text rows stand right before it.
const LEAD_LINES = 32
// The assistant rows kept beside them: far more than one reply writes before its later calls.
const REPLY_LINES = 256
const ROW_TYPES = ['assistant', 'user', 'progress']
// The ids of a row's reply and calls, matched in its text so that earlier rows are not parsed.
const ROW_ID_PATTERN = /"id":"([^"]+)"/g

export type Block = { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; text?: unknown; is_error?: boolean }
type Row = { type?: string; uuid?: string; isSidechain?: boolean; message?: { id?: string; content?: unknown } }

export function getBlockText(block: Block): string {
  if (typeof block.content === 'string') return block.content
  if (!Array.isArray(block.content)) return ''

  return (block.content as Block[])
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('\n')
}

export function parseRow(line: string): Row | undefined {
  try {
    const row = JSON.parse(line) as Row | null

    return row === null || row.isSidechain === true ? undefined : row
  } catch {
    return undefined
  }
}

// A row's text only says which types it may be: a tool input or a nested message holds type fields of its own, so a line
// with more than one is parsed and its top-level type decides.
export function getRowType(line: string): string | undefined {
  const marked = ROW_TYPES.filter(type => line.includes(`"type":"${type}"`))

  return marked.length > 1 ? parseRow(line)?.type : marked[0]
}

const getTextKey = (replyId: string | undefined, text: string): string => JSON.stringify([replyId, text])

export const getBlocks = (row: Row): Block[] => (Array.isArray(row.message?.content) ? (row.message.content as Block[]) : [])

// A string stays as it is, so a long command or file reads by lines.
const formatInput = (input: Record<string, unknown>): string =>
  Object.entries(input)
    .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('\n')

// The steps from the call `first` to the result of the call `last`, as text. The transcript holds kept rows again after
// a compaction, under fresh uuids: each call, result and text of one reply counts once, and what a reply or call from
// before the stretch wrote does not count. The user's words stay in context.
class Replay {
  private readonly parts: string[] = []
  private readonly rowIds = new Set<string>()
  private readonly replyTexts = new Set<string>()
  private readonly tools = new Map<string, string>()
  private readonly answered = new Set<string>()
  private lead: string[] = []
  private replyLines: string[] = []
  private readonly earlierIds = new Set<string>()
  private firstReplyId: string | undefined
  private isStarted = false
  private isLastAnswered = false
  private isDone = false

  constructor(
    private readonly first: string,
    private readonly last: string,
  ) {}

  // Undefined when the transcript does not hold both ends of the stretch.
  get text(): string | undefined {
    return this.isLastAnswered ? this.parts.join('\n') : undefined
  }

  // Returns true once the stretch is complete.
  addLine(line: string): boolean {
    if (this.isStarted) this.addRow(parseRow(line))
    else this.findStart(line)

    return this.isDone
  }

  private findStart(line: string): void {
    const row = line.includes(this.first) ? parseRow(line) : undefined
    if (row?.type !== 'assistant' || !getBlocks(row).some(block => block.type === 'tool_use' && block.id === this.first)) {
      this.remember(line)
      return
    }

    const before: Row[] = []
    for (const earlier of this.lead.reverse().map(parseRow)) {
      if (earlier?.type === 'user') break
      if (earlier?.type === 'assistant') before.unshift(earlier)
    }
    this.lead = []
    this.firstReplyId = row.message?.id
    this.isStarted = true
    for (const each of [...before, row]) this.addRow(each)
    // Only now, so that a lead row repeating an earlier text of its reply still reads.
    this.markEarlierTexts()
  }

  // The reply of the first call may have written before the lead rows: a copy of that prose is not part of the stretch.
  private markEarlierTexts(): void {
    for (const line of this.replyLines.reverse()) {
      const row = parseRow(line)
      if (row?.type !== 'assistant') continue
      if (row.message?.id !== this.firstReplyId) break
      for (const block of getBlocks(row)) {
        if (block.type === 'text' && typeof block.text === 'string') this.replyTexts.add(getTextKey(this.firstReplyId, block.text))
      }
    }
    this.replyLines = []
  }

  // Progress rows carry messages of their own; they and every other kind of row are passed over.
  private remember(line: string): void {
    const type = getRowType(line)
    if (type !== 'assistant' && type !== 'user') return

    this.lead.push(line)
    if (this.lead.length > LEAD_LINES) this.lead.shift()
    if (type !== 'assistant') return

    this.replyLines.push(line)
    if (this.replyLines.length > REPLY_LINES) this.replyLines.shift()
    for (const match of line.matchAll(ROW_ID_PATTERN)) this.earlierIds.add(match[1]!)
  }

  private addRow(row: Row | undefined): void {
    if (row === undefined || (row.type !== 'assistant' && row.type !== 'user')) return
    // An assistant row after the last result opens the next step.
    if (row.type === 'assistant' && this.isLastAnswered) {
      this.isDone = true
      return
    }
    if (row.uuid !== undefined) {
      if (this.rowIds.has(row.uuid)) return
      this.rowIds.add(row.uuid)
    }
    for (const block of getBlocks(row)) {
      if (row.type === 'assistant') this.addAssistantBlock(block, row.message?.id)
      else this.addResultBlock(block)
    }
    if (this.isLastAnswered && this.answered.size === this.tools.size) this.isDone = true
  }

  private addAssistantBlock(block: Block, replyId: string | undefined): void {
    const profile = getProfile()
    if (block.type === 'text' && typeof block.text === 'string') {
      const key = getTextKey(replyId, block.text)
      // The reply of the first call also wrote the rows before it, so its earlier texts are marked one by one.
      const isEarlierReply = replyId !== this.firstReplyId && replyId !== undefined && this.earlierIds.has(replyId)
      if (isEarlierReply || (replyId !== undefined && this.replyTexts.has(key))) return
      this.replyTexts.add(key)
      this.parts.push(profile.textLabel, block.text)
      return
    }
    if (block.type !== 'tool_use' || block.id === undefined || this.tools.has(block.id) || this.earlierIds.has(block.id)) return

    const tool = block.name ?? ''
    this.tools.set(block.id, tool)
    this.parts.push(profile.buildCallLabel(tool), formatInput(block.input ?? {}))
  }

  private addResultBlock(block: Block): void {
    const id = block.tool_use_id
    if (block.type !== 'tool_result' || id === undefined) return
    const tool = this.tools.get(id)
    if (tool === undefined || this.answered.has(id)) return

    this.answered.add(id)
    this.parts.push(getProfile().buildResultLabel(tool, block.is_error === true), getBlockText(block).replace(ANY_CONTEXT_LINE_PATTERN, ''))
    if (id === this.last) this.isLastAnswered = true
  }
}

export async function findSteps($: EngineInterface, file: TranscriptFile, first: string, last: string): Promise<string | undefined> {
  const replay = new Replay(first, last)
  await scanTranscriptLines($, file, line => replay.addLine(line))

  return replay.text
}
