import type { SessionMessage } from 'claude-code'
import type { Profile } from './profiles'
import { countChars, type Output, type Unit } from './steps'

type Cut = { from: number; to: number; note: string }
type Reply = { cuts: Cut[]; hide: number[]; state: string }
// `ids`: what recall can be asked for, the note ids and the hidden output ids.
export type Edit = { messages: SessionMessage[]; cutCount: number; cutStepCount: number; noteChars: number; hiddenCount: number; savedChars: number; ids: string[] }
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

export function parseReply(text: string, profile: Profile): Reply {
  const parsed = readJson(text)
  if (!isRecord(parsed)) throw badReply()

  const keys = profile.replyKeys
  const cuts = parsed[keys.cuts]
  const hide = parsed[keys.hide]
  const state = parsed[keys.state]
  if (!Array.isArray(cuts) || !Array.isArray(hide) || typeof state !== 'string' || !hide.every(Number.isInteger)) throw badReply()

  return {
    cuts: cuts.map(cut => {
      if (!isRecord(cut)) throw badReply()
      const from = cut[keys.from]
      const to = cut[keys.to]
      const note = cut[keys.note]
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

// Returns undefined for a cut that cannot be applied: an empty note, a step with an unpaired call or result, no step or
// note with a tool call, or a note no shorter than what it replaces. User units in the range stay. Edge units without a
// tool call give no recall id, so the range is trimmed to those that do.
function planCut(units: readonly Unit[], cut: Cut, profile: Profile): Replacement | undefined {
  const note = cut.note.trim()
  const range = units.slice(cut.from - 1, cut.to)
  if (note === '' || range.some(unit => unit.kind === 'step' && !unit.isClosed)) return undefined

  const removable = range.filter(unit => unit.kind === 'step' || unit.kind === 'note')
  const first = removable.findIndex(unit => unit.ids !== undefined)
  if (first < 0) return undefined
  const removed = removable.slice(first, removable.findLastIndex(unit => unit.ids !== undefined) + 1)

  const id = `${removed[0]!.ids!.first}..${removed.at(-1)!.ids!.last}`
  const row: SessionMessage = { role: 'user', text: profile.buildNote({ id, note }), toolUses: [] }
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

// `units` cover the messages before the pending response; `outputs` are the large ones among them.
// There is no edit when nothing of the reply changes the history.
export function applyReply(messages: readonly SessionMessage[], units: readonly Unit[], outputs: readonly Output[], reply: Reply, profile: Profile): Applied {
  validateNumbers(units, reply)
  const replacements = reply.cuts.map(cut => planCut(units, cut, profile)).filter(replacement => replacement !== undefined)
  const droppedCutCount = reply.cuts.length - replacements.length

  // A number that is no step, or a step an applied cut replaces, has nothing to hide.
  const isHideable = (number: number) =>
    units[number - 1]!.kind === 'step' && !replacements.some(({ cut }) => number >= cut.from && number <= cut.to)
  const hiddenIds = new Set(reply.hide.filter(isHideable).flatMap(number => units[number - 1]!.callIds))
  const hidden = outputs.filter(output => hiddenIds.has(output.id))
  if (replacements.length === 0 && hidden.length === 0) return { droppedCutCount }

  const stubs = new Map(hidden.map(output => [output.id, profile.buildStub(output)]))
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
  const edited: SessionMessage[] = []
  messages.forEach((message, index) => {
    const note = notes.get(index)
    if (note !== undefined) edited.push(note)
    if (index === pendingStart && state !== '') edited.push({ role: 'user', text: profile.buildState(state), toolUses: [] })
    if (!removed.has(index)) edited.push(hideInMessage(message, stubs))
  })

  return {
    droppedCutCount,
    edit: {
      messages: edited,
      cutCount: replacements.length,
      cutStepCount: replacements.flatMap(replacement => replacement.units).filter(unit => unit.kind === 'step').length,
      noteChars: replacements.reduce((sum, replacement) => sum + replacement.note.text.length, 0),
      hiddenCount: hidden.length,
      savedChars: countChars(messages) - countChars(edited),
      ids: [...replacements.map(replacement => replacement.id), ...hidden.map(output => output.id)],
    },
  }
}
