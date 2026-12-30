import type { SessionMessage } from 'claude-code'
import type { Queued } from './pending'
import { countChars, type Output, type Unit } from './steps'
import { getReportId, TEXTS } from './texts'

type Cut = { from: number; to: number; note: string }
type Reply = { cuts: Cut[]; hide: number[]; state: string }
// `ids`: what recall can be asked for, the note ids and the hidden output ids. `restored`: the queued messages added
// back as rows; the history held them before the edit too, though the messages given to it did not.
export type Edit = { messages: SessionMessage[]; restored: SessionMessage[]; cutCount: number; cutStepCount: number; cutReportCount: number; noteChars: number; hiddenCount: number; savedChars: number; ids: string[] }
type Applied = { droppedCutCount: number; edit?: Edit }

// The code names the fallback in the ledger; the message goes to the log. Neither holds model text.
export class PlanFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

// A cut that passed: the units it removes and the note row that stands for them.
type Replacement = { cut: Cut; units: Unit[]; note: SessionMessage; id: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const badReply = () => new PlanFailure('bad-reply', 'the fork reply has the wrong shape')

// The whole reply when it is JSON, so that an object is never cut out of an array.
function readJson(text: string): unknown {
  try {
    return JSON.parse(text.trim())
  } catch {
    // A model may wrap the object in a code fence or a sentence.
  }
  try {
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  } catch {
    throw new PlanFailure('bad-reply', 'the fork reply is not JSON')
  }
}

export function parseReply(text: string): Reply {
  const parsed = readJson(text)
  if (!isRecord(parsed)) throw badReply()

  const { cuts, hide, state } = parsed
  if (!Array.isArray(cuts) || !Array.isArray(hide) || typeof state !== 'string' || !hide.every(Number.isInteger)) throw badReply()

  return {
    cuts: cuts.map(cut => {
      if (!isRecord(cut)) throw badReply()
      const { from, to, note } = cut
      if (!Number.isInteger(from) || !Number.isInteger(to) || typeof note !== 'string') throw badReply()

      return { from: from as number, to: to as number, note }
    }),
    hide: hide as number[],
    state,
  }
}

// Numbers that point nowhere and crossing cuts mean the reply's structure cannot be trusted: nothing of it applies.
function validateNumbers(units: readonly Unit[], reply: Reply): void {
  const isInBounds = (number: number) => number >= 1 && number <= units.length
  if (!reply.cuts.every(cut => isInBounds(cut.from) && isInBounds(cut.to) && cut.from <= cut.to)) throw new PlanFailure('bad-range', 'a cut is out of bounds')

  const ordered = [...reply.cuts].sort((first, second) => first.from - second.from)
  if (ordered.some((cut, index) => index > 0 && cut.from <= ordered[index - 1]!.to)) throw new PlanFailure('overlap', 'two cuts overlap')
  if (!reply.hide.every(isInBounds)) throw new PlanFailure('bad-range', 'a number to hide is out of bounds')
}

// Returns undefined for a cut that cannot be applied: an empty note, a step with an unpaired call or result, nothing with
// a recall id (a step with a tool call, a note or a report), or a note no shorter than what it replaces. User units in
// the range stay. The range is trimmed to the units that give recall ids at its edges.
function planCut(units: readonly Unit[], cut: Cut): Replacement | undefined {
  const note = cut.note.trim()
  const range = units.slice(cut.from - 1, cut.to)
  if (note === '' || range.some(unit => unit.kind === 'step' && !unit.isClosed)) return undefined

  const removable = range.filter(unit => unit.kind === 'step' || unit.kind === 'note' || unit.kind === 'report')
  const first = removable.findIndex(unit => unit.ids !== undefined)
  if (first < 0) return undefined
  const removed = removable.slice(first, removable.findLastIndex(unit => unit.ids !== undefined) + 1)

  const id = `${removed[0]!.ids!.first}..${removed.at(-1)!.ids!.last}`
  const row: SessionMessage = { role: 'user', text: TEXTS.buildNote({ id, note }), toolUses: [] }
  if (row.text.length >= removed.reduce((sum, unit) => sum + unit.chars, 0)) return undefined

  return { cut, units: removed, note: row, id }
}

// Only the user's tool_result rows are rewritten. A rebuilt assistant row loses the
// engine's grouping of parallel tool_use rows, and the results of the other calls of
// that group are then sent as missing.
// A changed message loses its handle, so the engine builds it from these fields.
function hideInMessage(message: SessionMessage, stubs: Map<string, string>): SessionMessage {
  const results = message.toolResults ?? []
  if (!results.some(result => stubs.has(result.tool_use_id))) return message

  const changed = {
    ...message,
    toolResults: results.map(result => {
      const stub = stubs.get(result.tool_use_id)

      return stub === undefined ? result : { ...result, text: stub, result: undefined }
    }),
  }
  delete changed.handle

  return changed
}

// The queued messages the edit would drop, as user rows by the index of the message each stands before: the end of the
// unit that answers the call before it, moved on while a row there would part a call from its result.
function placeQueued(messages: readonly SessionMessage[], units: readonly Unit[], queued: readonly Queued[], removed: ReadonlySet<number>, stubs: Map<string, string>): Map<number, SessionMessage[]> {
  const read = messages.slice(0, units.at(-1)?.end ?? 0)
  const answeredAt = new Map(read.flatMap((message, at) => (message.toolResults ?? []).map(result => [result.tool_use_id, at] as const)))
  const isParting = (unit: Unit | undefined) =>
    unit !== undefined && (unit.kind === 'step' ? !unit.isClosed : (messages[unit.start]!.toolResults?.length ?? 0) > 0)
  const placed = new Map<number, SessionMessage[]>()
  for (const { anchor, text } of queued) {
    const at = answeredAt.get(anchor)
    // A removed row and a rebuilt one take along what the engine kept beside them.
    if (at === undefined || (!removed.has(at) && hideInMessage(messages[at]!, stubs) === messages[at])) continue
    // A cut's note leads recall to a task report; nothing leads there from a stub.
    if (removed.has(at) && getReportId(text) !== undefined) continue
    let index = units.findIndex(unit => at < unit.end)
    while (isParting(units[index + 1])) index++
    const { end } = units[index]!
    placed.set(end, [...(placed.get(end) ?? []), { role: 'user', text, toolUses: [] }])
  }

  return placed
}

// `units` cover the messages before the pending response; `outputs` are the large ones among them.
// There is no edit when nothing of the reply changes the history.
export function applyReply(messages: readonly SessionMessage[], units: readonly Unit[], outputs: readonly Output[], reply: Reply, queued: readonly Queued[]): Applied {
  validateNumbers(units, reply)
  const replacements = reply.cuts.map(cut => planCut(units, cut)).filter(replacement => replacement !== undefined)
  const droppedCutCount = reply.cuts.length - replacements.length

  // A number that is no step, or a step an applied cut replaces, has nothing to hide.
  const isHideable = (number: number) =>
    units[number - 1]!.kind === 'step' && !replacements.some(({ cut }) => number >= cut.from && number <= cut.to)
  const hiddenIds = new Set(reply.hide.filter(isHideable).flatMap(number => units[number - 1]!.callIds))
  const hidden = outputs.filter(output => hiddenIds.has(output.id))
  if (replacements.length === 0 && hidden.length === 0) return { droppedCutCount }

  const stubs = new Map(hidden.map(output => [output.id, TEXTS.buildStub(output)]))
  const removed = new Set<number>()
  const notes = new Map<number, SessionMessage>()
  for (const replacement of replacements) {
    notes.set(replacement.units[0]!.start, replacement.note)
    for (const unit of replacement.units) {
      for (let index = unit.start; index < unit.end; index++) removed.add(index)
    }
  }

  // A new state note replaces the earlier ones the fork saw; without one they stay. The fork has not seen the pending
  // response, so its state note stands before it.
  const state = reply.state.trim()
  if (state !== '') {
    for (const unit of units) if (unit.kind === 'state') removed.add(unit.start)
  }
  const pendingStart = units.at(-1)?.end ?? 0
  const placed = placeQueued(messages, units, queued, removed, stubs)
  const restored = [...placed.values()].flat()
  const edited: SessionMessage[] = []
  messages.forEach((message, index) => {
    edited.push(...(placed.get(index) ?? []))
    const note = notes.get(index)
    if (note !== undefined) edited.push(note)
    if (index === pendingStart && state !== '') edited.push({ role: 'user', text: TEXTS.buildState(state), toolUses: [] })
    if (!removed.has(index)) edited.push(hideInMessage(message, stubs))
  })

  const removedUnits = replacements.flatMap(replacement => replacement.units)

  return {
    droppedCutCount,
    edit: {
      messages: edited,
      restored,
      cutCount: replacements.length,
      cutStepCount: removedUnits.filter(unit => unit.kind === 'step').length,
      cutReportCount: removedUnits.filter(unit => unit.kind === 'report').length,
      noteChars: replacements.reduce((sum, replacement) => sum + replacement.note.text.length, 0),
      hiddenCount: hidden.length,
      savedChars: countChars(messages) + countChars(restored) - countChars(edited),
      ids: [...replacements.map(replacement => replacement.id), ...hidden.map(output => output.id)],
    },
  }
}
