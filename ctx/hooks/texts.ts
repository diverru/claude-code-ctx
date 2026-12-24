import { DEFAULT_LIMIT, DEFAULT_MATCHES, MATCH_CHARS, MAX_LIMIT, MAX_REPLY_CHARS, MIN_OUTPUT_CHARS } from './limits'

export type StubFields = { size: number; tool: string; head: string; id: string }
export type ForkRow = { number: number; kind: string; size: number; label: string }
export type NoteFields = { id: string; note: string }

// What a unit of the history is called in the list; `openStep` has an unpaired call or result.
export type UnitKinds = { step: string; openStep: string; user: string; note: string; state: string }

// The keys of the JSON object the fork answers with.
export type ReplyKeys = { cuts: string; from: string; to: string; note: string; hide: string; state: string }

// The names of the recall tool's input fields: the schema, the parser and the hints all read them from here.
export type RecallFields = { id: string; pattern: string; offset: string; limit: string; charOffset: string }

// The error texts of the recall tool: the model reads them as the tool's answer.
export type RecallErrors = {
  idRequired: string
  patternType: string
  wholeNumber: (field: string, minimum: number) => string
  partWithPattern: string
  offsetPastEnd: (offset: number, total: number) => string
  partPastEnd: (partStart: number, line: number, length: number) => string
  badPattern: string
  notFound: (id: string, scan?: { scannedMiB: number; totalMiB: number }) => string
  noteNotFound: (id: string, scan?: { scannedMiB: number; totalMiB: number }) => string
  noTranscript: string
  failed: (detail: string) => string
}

// Every string the model reads. The tool names are literals in register.ts.
export type Texts = {
  fields: RecallFields
  keepField: string
  recallDescription: string
  recallInputSchema: Record<string, unknown>
  hideDescription: string
  hideInputSchema: Record<string, unknown>
  queuedText: string
  subagentDeniedText: string
  editingRefusedText: string
  stubPrefix: string
  buildStub: (fields: StubFields) => string
  contextLinePattern: RegExp
  buildContextLine: (tokens: number, window: number) => string
  kinds: UnitKinds
  replyKeys: ReplyKeys
  // The whole header line of a note row; the two groups are the ids of the first and the last call it replaced.
  notePattern: RegExp
  buildNote: (fields: NoteFields) => string
  // The whole header line of a state note.
  stateHeader: string
  buildState: (state: string) => string
  // The lines of a recalled stretch of work.
  textLabel: string
  buildCallLabel: (tool: string) => string
  buildResultLabel: (tool: string, isError: boolean) => string
  buildForkPrompt: (rows: ForkRow[], guidance?: string) => string
  rangeFooter: (start: number, last: number, total: number, nextLine?: number) => string
  partFooter: (line: number, from: number, to: number, length: number) => string
  matchesFooter: (shown: number, count: number, start: number, end: number, nextOffset?: number) => string
  buildPartLabel: (line: number, from: number) => string
  buildSpanLabel: (line: number, from: number, to: number, length: number) => string
  errors: RecallErrors
}

const kilo = (value: number): number => Math.round(value / 1000)

type Described = { type: string; description: string; minimum?: number; maximum?: number }

function buildRecallSchema(fields: RecallFields, text: { id: string; pattern: string; offset: string; limit: string; charOffset: string }): Record<string, unknown> {
  const properties: Record<string, Described> = {
    [fields.id]: { type: 'string', description: text.id },
    [fields.pattern]: { type: 'string', description: text.pattern },
    [fields.offset]: { type: 'integer', minimum: 1, description: text.offset },
    [fields.limit]: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: text.limit },
    [fields.charOffset]: { type: 'integer', minimum: 0, description: text.charOffset },
  }

  return { type: 'object', properties, required: [fields.id] }
}

const FIELDS: RecallFields = { id: 'id', pattern: 'pattern', offset: 'offset', limit: 'limit', charOffset: 'char_offset' }

const STATE_HEADER = "[Where the work stands, written by the assistant at compaction; these are not the user's words.]"

export const TEXTS: Texts = {
  fields: FIELDS,
  keepField: 'keep',
  recallDescription: [
    'Returns the original text of a tool output hidden at compaction (a result that starts with "[Output hidden at compaction"), or of the work a note condensed (a note that starts with "[Condensed by the assistant").',
    `Pass its id; lines are numbered from 1. Without pattern or offset it returns the first ${DEFAULT_LIMIT} lines and the line count.`,
    `A reply holds at most ${MAX_REPLY_CHARS} chars and its last line says how to read on. With pattern, a matching line shows ${MATCH_CHARS} chars around the match.`,
  ].join(' '),
  recallInputSchema: buildRecallSchema(FIELDS, {
    id: 'The id from the hidden-output message or from a note.',
    pattern: 'A JavaScript regular expression; only matching lines come back.',
    offset: 'First line to read or search from, 1-based.',
    limit: `Lines to return (default ${DEFAULT_LIMIT}); with pattern, matches (default ${DEFAULT_MATCHES}).`,
    charOffset: 'Without pattern: character of the offset line to start at, 0-based, for a long line.',
  }),
  hideDescription:
    'Queues a tidy-up of the context until the session is idle: finished work and dead ends become short notes of your own, old large tool outputs become stubs, and recall brings any original back. It rewrites the prompt cache once: call it only when the context is large and much of it is done with.',
  hideInputSchema: { type: 'object', properties: { keep: { type: 'string', description: 'What must stay word for word.' } } },
  queuedText: 'Queued: the tidy-up runs when the session is idle.',
  subagentDeniedText: 'hide works in the main conversation only',
  editingRefusedText: 'hide is off for this session: this account does not let the mod edit the history',
  stubPrefix: '[Output hidden at compaction',
  buildStub: ({ size, tool, head, id }) => `[Output hidden at compaction: ${size} chars from ${tool} "${head}". Read it back with recall, id ${id}.]`,
  contextLinePattern: /\n\[context: \d+k of \d+k tokens\]$/,
  buildContextLine: (tokens, window) => `[context: ${kilo(tokens)}k of ${kilo(window)}k tokens]`,
  kinds: { step: 'step', openStep: 'fixed step', user: 'user', note: 'note', state: 'state' },
  replyKeys: { cuts: 'cuts', from: 'from', to: 'to', note: 'note', hide: 'hide', state: 'state' },
  notePattern: /^\[Condensed by the assistant: my own note about my earlier work, not the user's words\. Originals: recall id ([^\s.]+)\.\.([^\s.]+)\.\]\n/,
  buildNote: ({ id, note }) => `[Condensed by the assistant: my own note about my earlier work, not the user's words. Originals: recall id ${id}.]\n${note}`,
  stateHeader: STATE_HEADER,
  buildState: state => `${STATE_HEADER}\n${state}`,
  textLabel: '[assistant]',
  buildCallLabel: tool => `[call ${tool}]`,
  buildResultLabel: (tool, isError) => `[${isError ? 'error' : 'result'} of ${tool}]`,
  buildForkPrompt: (rows, guidance) =>
    [
      'The conversation is being compacted. You choose which parts of your own work stay in it word for word and which a short note replaces. Think it through.',
      'You have no tools here. Reply with one JSON object and nothing else.',
      'Units, oldest first (number | kind | size | content):',
      ...rows.map(row => `${row.number} | ${row.kind} | ${row.size} chars | ${row.label}`),
      '',
      'Cut finished subtasks, dead ends and superseded attempts. A note says what was tried, what came out and why, with the exact names, numbers, paths and decisions that later work needs. Leave the work in progress uncut. User units stay where they are, so do not repeat their words.',
      '"cuts": ranges of units, both ends included, each replaced by its note, shorter than what it replaces. A range holds a step or a note, never a fixed step; ranges do not overlap. Cutting an earlier note folds it into the new one.',
      `"hide": steps outside the cuts whose outputs over ${MIN_OUTPUT_CHARS} chars can become stubs.`,
      '"state": the current goal, the open hypothesis and why, the next step.',
      'If the history is still too large afterwards, all of it may be summarized.',
      ...(guidance === undefined ? [] : [`Guidance on what to keep: ${guidance}`]),
      'Answer in this shape: {"cuts":[{"from":1,"to":2,"note":"..."}],"hide":[3],"state":"..."}',
    ].join('\n'),
  rangeFooter: (start, last, total, nextLine) =>
    `[lines ${start}-${last} of ${total}. ${nextLine === undefined ? 'End of output.' : `Pass offset=${nextLine} to read on.`}]`,
  partFooter: (line, from, to, length) => `[line ${line}, chars ${from}-${to - 1} of ${length}. Pass offset=${line} char_offset=${to} to read on.]`,
  matchesFooter: (shown, count, start, end, nextOffset) =>
    `[${shown} of ${count} matching lines, searched lines ${start}-${end}.${nextOffset === undefined ? '' : ` Pass offset=${nextOffset} to see the rest, or narrow the pattern.`}]`,
  buildPartLabel: (line, from) => `${line} (from char ${from})`,
  buildSpanLabel: (line, from, to, length) => `${line} (chars ${from}-${to} of ${length})`,
  errors: {
    idRequired: 'id is required: the one from the hidden-output message or from a note',
    patternType: 'pattern must be a string',
    wholeNumber: (field, minimum) => `${field} must be a whole number from ${minimum}`,
    partWithPattern: 'char_offset reads a part of a line and does not go with pattern',
    offsetPastEnd: (offset, total) => `offset ${offset} is past the last line (${total} lines)`,
    partPastEnd: (partStart, line, length) => `char_offset ${partStart} is past the end of line ${line} (${length} chars)`,
    badPattern: 'pattern is not a valid JavaScript regular expression',
    notFound: (id, scan) =>
      `no original tool result with id ${id} is in ${scan === undefined ? 'the transcript' : `the first ${scan.scannedMiB} MiB of the transcript (${scan.totalMiB} MiB in all)`}`,
    noteNotFound: (id, scan) =>
      `the work behind note ${id} was not found in ${scan === undefined ? 'the transcript' : `the first ${scan.scannedMiB} MiB of the transcript (${scan.totalMiB} MiB in all)`}`,
    noTranscript: 'this session keeps no transcript file',
    failed: detail => `recall failed: ${detail}`,
  },
}

// Sessions of earlier versions hold stubs, notes, state notes and context lines in this format: read, never written.
const EARLIER_FORMAT = {
  stubPrefix: '[Trimmed output',
  contextLinePattern: /\n\[ctx \d+k\/\d+k\]$/,
  notePattern: /^\[Self-summary of completed steps\. I, the model, wrote this; no person typed it\. Full record: read_saved key=([^\s.]+)\.\.([^\s.]+)\.\]\n/,
  stateHeader: '[Status right now, jotted by the model for itself while history was folded. Not a message from a person.]',
}

const FORMATS = [TEXTS, EARLIER_FORMAT]

// What the mod must recognize in a transcript, whichever format wrote it.
export const ANY_CONTEXT_LINE_PATTERN = new RegExp(FORMATS.map(format => format.contextLinePattern.source).join('|'))

export function isStubText(text: string): boolean {
  return FORMATS.some(format => text.startsWith(format.stubPrefix))
}

export function matchNote(text: string): RegExpExecArray | undefined {
  return FORMATS.map(format => format.notePattern.exec(text)).find(match => match !== null)
}

export function isStateText(text: string): boolean {
  return FORMATS.some(format => text.startsWith(`${format.stateHeader}\n`))
}
