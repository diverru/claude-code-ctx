import type { EngineInterface, On } from 'claude-code'
import { recordEvent } from './ledger'
import { DEFAULT_LIMIT, DEFAULT_MATCHES, MATCH_CHARS, MAX_LIMIT, MAX_REPLY_CHARS } from './limits'
import { ANY_CONTEXT_LINE_PATTERN, getProfile, isStubText } from './profiles'
import { type Block, findSteps, getBlockText } from './replay'
import { getSessionTranscript, MAX_SCAN_BYTES, scanTranscriptLines, TranscriptError, type TranscriptFile } from './transcript'
import { accountRecall } from './usage'

const MATCH_LEAD_CHARS = 40
// A note's id is the first and the last call it condensed; a hidden output's id is its own call, which holds no dots.
const CUT_ID_PATTERN = /^([^.]+)\.\.([^.]+)$/

// `tool_use_id` is reserved in a tool call's input, so the id comes under the profile's own field name.
type RecallInput = { id: string; pattern?: string; offset?: number; limit?: number; charOffset?: number }

class RecallError extends Error {}

function parseInput(rawInput: Record<string, unknown>): RecallInput {
  const { errors, fields } = getProfile()
  const id = rawInput[fields.id]
  const pattern = rawInput[fields.pattern]
  const offset = rawInput[fields.offset]
  const limit = rawInput[fields.limit]
  const charOffset = rawInput[fields.charOffset]
  if (typeof id !== 'string' || id === '') throw new RecallError(errors.idRequired)
  if (pattern !== undefined && typeof pattern !== 'string') throw new RecallError(errors.patternType)
  for (const [name, value, minimum] of [[fields.offset, offset, 1], [fields.limit, limit, 1], [fields.charOffset, charOffset, 0]] as const) {
    if (value !== undefined && !(Number.isInteger(value) && (value as number) >= minimum)) throw new RecallError(errors.wholeNumber(name, minimum))
  }
  if (pattern !== undefined && charOffset !== undefined) throw new RecallError(errors.partWithPattern)

  return { id, pattern, offset: offset as number | undefined, limit: limit as number | undefined, charOffset: charOffset as number | undefined }
}

// The transcript is JSONL; the original row holds the full text, a later row may hold the stub.
function readToolResult(line: string, id: string): string | undefined {
  let row: { message?: { content?: unknown } }
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  const content = row?.message?.content
  if (!Array.isArray(content)) return undefined

  const block = (content as Block[]).find(candidate => candidate?.type === 'tool_result' && candidate.tool_use_id === id)
  if (block === undefined) return undefined
  const text = getBlockText(block).replace(ANY_CONTEXT_LINE_PATTERN, '')

  return isStubText(text) ? undefined : text
}

async function findOutput($: EngineInterface, file: TranscriptFile, id: string): Promise<string | undefined> {
  let found: string | undefined
  await scanTranscriptLines($, file, line => {
    if (!line.includes(id)) return false
    found = readToolResult(line, id)

    return found !== undefined
  })

  return found
}

function isInsidePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false
  const code = text.charCodeAt(index)
  const previous = text.charCodeAt(index - 1)

  return code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
}

// A cut at or before the index, for a right edge, that does not split a surrogate pair.
function snapBack(text: string, index: number): number {
  return isInsidePair(text, index) ? index - 1 : index
}

// A cut at or after the index, for a left edge, that does not split a surrogate pair.
function snapForward(text: string, index: number): number {
  return isInsidePair(text, index) ? index + 1 : index
}

// Lines from the offset until the limit or the reply cap; a first line over the cap is served in parts.
function formatRange(lines: string[], input: RecallInput): string {
  const total = lines.length
  const start = input.offset ?? 1
  const limit = Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
  const charOffset = input.charOffset ?? 0
  const startLine = lines[start - 1]
  if (startLine === undefined) throw new RecallError(getProfile().errors.offsetPastEnd(start, total))
  if (charOffset > 0 && charOffset >= startLine.length) throw new RecallError(getProfile().errors.partPastEnd(charOffset, start, startLine.length))

  const shown: string[] = []
  let usedChars = 0
  let next = start
  for (; next <= Math.min(start + limit - 1, total); next++) {
    const line = lines[next - 1]!
    const from = next === start ? snapBack(line, charOffset) : 0
    const rest = line.slice(from)
    const label = from > 0 ? getProfile().buildPartLabel(next, from) : `${next}`
    if (usedChars + rest.length > MAX_REPLY_CHARS) {
      if (shown.length > 0) break
      const part = rest.slice(0, snapBack(rest, MAX_REPLY_CHARS))
      const to = from + part.length
      shown.push(`${label}: ${part}`)

      return [...shown, getProfile().partFooter(start, from, to, startLine.length)].join('\n')
    }
    usedChars += rest.length
    shown.push(`${label}: ${rest}`)
  }

  return [...shown, getProfile().rangeFooter(start, next - 1, total, next <= total ? next : undefined)].join('\n')
}

// Each match shows MATCH_CHARS of its line, starting a little before the match.
function formatMatches(lines: string[], input: RecallInput): string {
  const start = input.offset ?? 1
  const limit = Math.min(input.limit ?? DEFAULT_MATCHES, MAX_LIMIT)
  if (start > lines.length) throw new RecallError(getProfile().errors.offsetPastEnd(start, lines.length))

  let regex: RegExp
  try {
    regex = new RegExp(input.pattern as string)
  } catch {
    throw new RecallError(getProfile().errors.badPattern)
  }

  const shown: string[] = []
  let matchCount = 0
  let usedChars = 0
  let lastShown = start - 1
  let isFull = false
  for (let number = start; number <= lines.length; number++) {
    const line = lines[number - 1]!
    const match = regex.exec(line)
    if (match === null) continue
    matchCount++
    if (isFull) continue

    // Near the line end the window is clamped to it, so the right edge stays at the end and the left edge moves.
    // A left edge is at most 1 past a start that is 40 before the match, so it never passes the match.
    const windowStart = Math.max(0, Math.min(match.index - MATCH_LEAD_CHARS, line.length - MATCH_CHARS))
    const windowEnd = Math.min(windowStart + MATCH_CHARS, line.length)
    const from = snapForward(line, windowStart)
    const part = line.slice(from, snapBack(line, windowEnd))
    const label = part.length === line.length ? `${number}` : getProfile().buildSpanLabel(number, from, from + part.length - 1, line.length)
    if (shown.length >= limit || usedChars + part.length > MAX_REPLY_CHARS) {
      isFull = true
      continue
    }
    usedChars += part.length
    lastShown = number
    shown.push(`${label}: ${part}`)
  }

  const footer = getProfile().matchesFooter(shown.length, matchCount, start, lines.length, shown.length < matchCount ? lastShown + 1 : undefined)

  return [...shown, footer].join('\n')
}

async function recall($: EngineInterface, input: RecallInput): Promise<string> {
  const file = await getSessionTranscript($)
  const cut = CUT_ID_PATTERN.exec(input.id)
  const text = cut === null ? await findOutput($, file, input.id) : await findSteps($, file, cut[1]!, cut[2]!)
  if (text === undefined) {
    const scan = file.size > MAX_SCAN_BYTES ? { scannedMiB: MAX_SCAN_BYTES / 2 ** 20, totalMiB: Math.round(file.size / 2 ** 20) } : undefined

    const { errors } = getProfile()

    throw new RecallError(cut === null ? errors.notFound(input.id, scan) : errors.noteNotFound(input.id, scan))
  }

  const lines = text.split('\n')

  return input.pattern === undefined ? formatRange(lines, input) : formatMatches(lines, input)
}

// The validator accepts $ passed only to a function declared at the top of the file.
async function serveRecall($: EngineInterface, e: unknown) {
  try {
    const input = parseInput(e as Record<string, unknown>)
    const result = await recall($, input)
    // Before the ledger line: a session without totals starts from its ledger.
    const compactionAt = await accountRecall($, result.length, input.id)
    await recordEvent($, { event: 'recall', returnedChars: result.length, compactionAt })

    return { result }
  } catch (error) {
    return { deny: error instanceof RecallError || error instanceof TranscriptError ? error.message : getProfile().errors.failed(String(error).slice(0, 200)) }
  }
}

// At tool.call the answer comes ahead of the permission check: reading the session's own transcript needs no prompt.
export function registerRecall(on: On): void {
  on('tool.call', { tool: 'mcp__ctx__recall' }, ($, e) => serveRecall($, e))
  on('tool.call', { tool: 'mcp__ctx__read_saved' }, ($, e) => serveRecall($, e))
}
