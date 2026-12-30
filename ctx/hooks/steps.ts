import type { SessionMessage } from 'claude-code'
import { MIN_OUTPUT_CHARS } from './limits'
import { getReportId, isStateText, matchNote } from './texts'

const INPUT_HEAD_CHARS = 120
const LIST_HEAD_CHARS = 80
const LABEL_CHARS = 240
const INPUT_HEAD_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query']
const SUMMARY_PATTERN = /<summary>([\s\S]*?)<\/summary>/

// The first and the last tool call or task report a unit stands for: recall finds the originals between them.
export type RecallIds = { first: string; last: string }

export type Unit = {
  kind: 'step' | 'user' | 'report' | 'note' | 'state'
  // The messages the unit covers: from `start` up to, not including, `end`.
  start: number
  end: number
  // Every call of a step has its result in it and every result its call, and no earlier call is answered from it
  // or after it, so it can be replaced whole.
  isClosed: boolean
  // The ids of a step's calls and of the results it holds.
  callIds: string[]
  ids?: RecallIds
  chars: number
  // What the list shows of the unit's content, one bounded line.
  label: string
}

export type Output = { id: string; tool: string; head: string; size: number }

const flatten = (text: string): string => text.replace(/\s+/g, ' ').trim()

const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}...` : text)

const getListHead = (text: string): string => `"${clip(flatten(text), LIST_HEAD_CHARS)}"`

function getInputHead(input: Record<string, unknown>, limit: number): string {
  const key = INPUT_HEAD_KEYS.find(name => typeof input[name] === 'string')
  const raw = key === undefined ? JSON.stringify(input) : String(input[key])

  return flatten(raw).slice(0, limit)
}

export function countChars(messages: readonly SessionMessage[]): number {
  let chars = 0

  for (const message of messages) {
    chars += message.text.length
    chars += message.toolUses.reduce((sum, use) => sum + JSON.stringify(use.input).length, 0)
    chars += (message.toolResults ?? []).reduce((sum, result) => sum + result.text.length, 0)
  }

  return chars
}

export type KindChars = { steps: number; toolOutputs: number; toolInputs: number; userText: number; reports: number; notes: number; state: number }

// The same characters `countChars` counts, by what they are.
export function countKindChars(messages: readonly SessionMessage[]): KindChars {
  const chars: KindChars = { steps: 0, toolOutputs: 0, toolInputs: 0, userText: 0, reports: 0, notes: 0, state: 0 }

  for (const message of messages) {
    chars.toolInputs += message.toolUses.reduce((sum, use) => sum + JSON.stringify(use.input).length, 0)
    chars.toolOutputs += (message.toolResults ?? []).reduce((sum, result) => sum + result.text.length, 0)
    chars[getTextKind(message)] += message.text.length
  }

  return chars
}

export function findLargeOutputs(messages: readonly SessionMessage[]): Output[] {
  const uses = new Map(messages.flatMap(message => message.toolUses).map(use => [use.tool_use_id, use]))

  return messages
    .flatMap(message => message.toolResults ?? [])
    .filter(result => result.text.length > MIN_OUTPUT_CHARS)
    .map(result => {
      const use = uses.get(result.tool_use_id)

      return {
        id: result.tool_use_id,
        tool: use?.tool ?? 'unknown tool',
        head: use === undefined ? '' : getInputHead(use.input, INPUT_HEAD_CHARS),
        size: result.text.length,
      }
    })
}

const isResultOnly = (message: SessionMessage): boolean => message.role === 'user' && (message.toolResults?.length ?? 0) > 0 && message.text.trim() === ''

function buildStep(messages: readonly SessionMessage[], start: number, end: number): Unit {
  const rows = messages.slice(start, end)
  const uses = rows.flatMap(message => message.toolUses)
  const useIds = uses.map(use => use.tool_use_id)
  const resultIds = rows.flatMap(message => message.toolResults ?? []).map(result => result.tool_use_id)
  const label =
    uses.length === 0
      ? getListHead(rows.map(message => message.text).join(' '))
      : uses.map(use => `${use.tool} "${getInputHead(use.input, LIST_HEAD_CHARS)}"`).join('; ')

  return {
    kind: 'step',
    start,
    end,
    isClosed: useIds.every(id => resultIds.includes(id)) && resultIds.every(id => useIds.includes(id)),
    callIds: [...new Set([...useIds, ...resultIds])],
    ids: useIds.length === 0 ? undefined : { first: useIds[0]!, last: useIds.at(-1)! },
    chars: countChars(rows),
    label: clip(label, LABEL_CHARS),
  }
}

// Only such a row can be a note, a state note or a task report: beside tool results the same text is the user's.
const isUserRowWithoutResults = (message: SessionMessage): boolean => message.role === 'user' && (message.toolResults?.length ?? 0) === 0

// What a row's own text is, and the unit a user row of it makes.
const UNIT_KINDS = { steps: 'step', userText: 'user', reports: 'report', notes: 'note', state: 'state' } as const

function getTextKind(message: SessionMessage): keyof typeof UNIT_KINDS {
  if (message.role === 'assistant') return 'steps'
  if (!isUserRowWithoutResults(message)) return 'userText'
  if (matchNote(message.text) !== undefined) return 'notes'
  if (isStateText(message.text)) return 'state'

  return getReportId(message.text) === undefined ? 'userText' : 'reports'
}

// A report is recalled by its own id, a note by the ids of what it replaced.
function getRowIds(text: string, kind: Unit['kind']): RecallIds | undefined {
  if (kind === 'report') {
    const id = getReportId(text)!
    return { first: id, last: id }
  }
  if (kind !== 'note') return undefined
  const note = matchNote(text)!

  return { first: note[1]!, last: note[2]! }
}

// What the list shows of a row: a note or a state opens with a fixed header line, a report names itself in its summary.
function getRowContent(text: string, kind: Unit['kind']): string {
  if (kind === 'user') return text
  if (kind === 'report') return SUMMARY_PATTERN.exec(text)?.[1] ?? text

  return text.slice(text.indexOf('\n') + 1)
}

// A row with text of its own: the user's words, a task report, an earlier note of this mod or its state note.
function buildTextUnit(message: SessionMessage, index: number): Unit {
  const kind = UNIT_KINDS[getTextKind(message)]

  return {
    kind,
    start: index,
    end: index + 1,
    isClosed: true,
    callIds: [],
    ids: getRowIds(message.text, kind),
    chars: countChars([message]),
    label: getListHead(getRowContent(message.text, kind)),
  }
}

// A step is a run of assistant rows with the result-only rows after it; every other user row is a unit of its own.
// The results of one streamed response may come after a later step of it: a note there would part call and result.
export function splitUnits(messages: readonly SessionMessage[]): Unit[] {
  const units: Unit[] = []
  const answeredAt = new Map(messages.flatMap((message, at) => (message.toolResults ?? []).map(result => [result.tool_use_id, at] as const)))
  // The last row that answers a call made before the current one.
  let reach = -1
  let index = 0

  while (index < messages.length) {
    const message = messages[index]!
    if (message.role === 'user' && !isResultOnly(message)) {
      units.push(buildTextUnit(message, index))
      index++
      continue
    }
    let end = index
    while (messages[end]?.role === 'assistant') end++
    while (end < messages.length && isResultOnly(messages[end]!)) end++
    const step = buildStep(messages, index, end)
    units.push({ ...step, isClosed: step.isClosed && reach < index })
    reach = step.callIds.reduce((last, id) => Math.max(last, answeredAt.get(id) ?? -1), reach)
    index = end
  }

  return units
}
