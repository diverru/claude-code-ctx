import type { EngineInterface } from 'claude-code'
import { ANY_CONTEXT_LINE_PATTERN, getCallId, getReportId, REPORT_END, TEXTS } from './texts'
import { scanTranscriptLines, type TranscriptFile } from './transcript'

// The conversation rows kept while the first call is looked for: its step's own text rows stand right before it.
const LEAD_LINES = 32
// The assistant rows kept beside them: far more than one reply writes before its later calls.
const REPLY_LINES = 256
const ROW_TYPES = ['assistant', 'user', 'progress']
// The ids of a row's reply and calls, matched in its text so that earlier rows are not parsed.
const ROW_ID_PATTERN = /"id":"([^"]+)"/g

export type Block = { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; text?: unknown; is_error?: boolean }
export type Row = {
  type?: string
  subtype?: string
  uuid?: string
  isSidechain?: boolean
  isMeta?: boolean
  message?: { id?: string; content?: unknown }
  attachment?: { type?: string; commandMode?: string; prompt?: unknown }
}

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

type Report = { id: string; text: string }

// Between turns a notification is a user row; one that arrives while the model works is a queued command.
function readNotification(row: Row): unknown {
  if (row.type === 'user') return row.message?.content
  if (row.type !== 'attachment' || row.attachment?.commandMode !== 'task-notification') return undefined

  return row.attachment.prompt
}

function readReport(row: Row): Report | undefined {
  const text = readNotification(row)
  if (typeof text !== 'string') return undefined
  const id = getReportId(text)

  return id === undefined ? undefined : { id, text }
}

// A string stays as it is, so a long command or file reads by lines.
const formatInput = (input: Record<string, unknown>): string =>
  Object.entries(input)
    .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join('\n')

// The stretch from `first` to `last` as text; each end is a call, `last` with its result, or a task report. The transcript
// holds kept rows again after a compaction, under fresh uuids: each call, result, report and text of one reply counts
// once, and what a reply, call or report from before the stretch wrote does not count. The user's words stay in context.
class Replay {
  private readonly parts: string[] = []
  private readonly rowIds = new Set<string>()
  private readonly replyTexts = new Set<string>()
  private readonly tools = new Map<string, string>()
  private readonly answered = new Set<string>()
  // The reports already printed, and those from before the stretch.
  private readonly reportIds = new Set<string>()
  private lead: string[] = []
  private replyLines: string[] = []
  private readonly earlierIds = new Set<string>()
  private firstReplyId: string | undefined
  private isStarted = false
  private isLastReached = false
  private isDone = false
  private readonly firstCallId: string

  constructor(
    private readonly first: string,
    private readonly last: string,
  ) {
    this.firstCallId = getCallId(first)
  }

  // Undefined when the transcript does not hold both ends of the stretch.
  get text(): string | undefined {
    return this.isLastReached ? this.parts.join('\n') : undefined
  }

  // Returns true once the stretch is complete.
  addLine(line: string): boolean {
    if (this.isStarted) this.addRow(parseRow(line))
    else this.findStart(line)

    return this.isDone
  }

  private findStart(line: string): void {
    // A report id is not in its row as one string; the call id in it is.
    const row = line.includes(this.firstCallId) ? parseRow(line) : undefined
    // A report starts its own stretch: no reply wrote rows for it.
    if (row !== undefined && readReport(row)?.id === this.first) {
      this.start([row])
      return
    }
    if (row?.type !== 'assistant' || !getBlocks(row).some(block => block.type === 'tool_use' && block.id === this.first)) {
      this.remember(line)
      return
    }

    const before: Row[] = []
    for (const earlier of this.lead.reverse().map(parseRow)) {
      if (earlier?.type === 'user') break
      if (earlier?.type === 'assistant') before.unshift(earlier)
    }
    this.firstReplyId = row.message?.id
    this.start([...before, row])
  }

  private start(rows: Row[]): void {
    this.isStarted = true
    this.lead = []
    for (const row of rows) this.addRow(row)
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
    this.rememberReport(line)
    const type = getRowType(line)
    if (type !== 'assistant' && type !== 'user') return

    this.lead.push(line)
    if (this.lead.length > LEAD_LINES) this.lead.shift()
    if (type !== 'assistant') return

    this.replyLines.push(line)
    if (this.replyLines.length > REPLY_LINES) this.replyLines.shift()
    for (const match of line.matchAll(ROW_ID_PATTERN)) this.earlierIds.add(match[1]!)
  }

  // Only a row that may be a report is parsed.
  private rememberReport(line: string): void {
    const row = line.includes(REPORT_END) ? parseRow(line) : undefined
    const report = row === undefined ? undefined : readReport(row)
    if (report !== undefined) this.reportIds.add(report.id)
  }

  private addRow(row: Row | undefined): void {
    if (row === undefined) return
    if (row.type === 'attachment') {
      this.addReport(row)
      return
    }
    if (row.type !== 'assistant' && row.type !== 'user') return
    // Past the end an assistant row opens the next step, and with no call open so does a conversation row that is no
    // meta row: what was queued may stand behind one, such as a skill's text after its result.
    if (this.isLastReached && (row.type === 'assistant' || (row.isMeta !== true && this.answered.size === this.tools.size))) {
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
    this.addReport(row)
  }

  // A queued report travels with the row before it, so one right behind the last row belongs to the stretch. A user
  // row there is a unit of its own.
  private addReport(row: Row): void {
    const report = readReport(row)
    if (report === undefined || this.reportIds.has(report.id)) return
    if (this.isLastReached && row.type === 'user') return

    this.reportIds.add(report.id)
    this.parts.push(TEXTS.reportLabel, report.text)
    if (report.id === this.last) this.isLastReached = true
  }

  private addAssistantBlock(block: Block, replyId: string | undefined): void {
    if (block.type === 'text' && typeof block.text === 'string') {
      const key = getTextKey(replyId, block.text)
      // The reply of the first call also wrote the rows before it, so its earlier texts are marked one by one.
      const isEarlierReply = replyId !== this.firstReplyId && replyId !== undefined && this.earlierIds.has(replyId)
      if (isEarlierReply || (replyId !== undefined && this.replyTexts.has(key))) return
      this.replyTexts.add(key)
      this.parts.push(TEXTS.textLabel, block.text)
      return
    }
    if (block.type !== 'tool_use' || block.id === undefined || this.tools.has(block.id) || this.earlierIds.has(block.id)) return

    const tool = block.name ?? ''
    this.tools.set(block.id, tool)
    this.parts.push(TEXTS.buildCallLabel(tool), formatInput(block.input ?? {}))
  }

  private addResultBlock(block: Block): void {
    const id = block.tool_use_id
    if (block.type !== 'tool_result' || id === undefined) return
    const tool = this.tools.get(id)
    if (tool === undefined || this.answered.has(id)) return

    this.answered.add(id)
    this.parts.push(TEXTS.buildResultLabel(tool, block.is_error === true), getBlockText(block).replace(ANY_CONTEXT_LINE_PATTERN, ''))
    if (id === this.last) this.isLastReached = true
  }
}

export async function findStretch($: EngineInterface, file: TranscriptFile, first: string, last: string): Promise<string | undefined> {
  const replay = new Replay(first, last)
  await scanTranscriptLines($, file, line => replay.addLine(line))

  return replay.text
}
