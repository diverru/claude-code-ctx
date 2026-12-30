import { DEFAULT_LIMIT, DEFAULT_MATCHES, MATCH_CHARS, MAX_LIMIT, MAX_REPLY_CHARS, MIN_OUTPUT_CHARS } from './limits'

const kilo = (value: number): number => Math.round(value / 1000)

type Scan = { scannedMiB: number; totalMiB: number }

const STATE_HEADER = "[Where the work stands, written by the assistant at compaction; these are not the user's words.]"

// The notification of a background task as Claude Code writes it; the two groups are its ids.
const REPORT_PATTERN = /^<task-notification>\n<task-id>([^\s.<]+)<\/task-id>\n<tool-use-id>([^\s.<@]+)<\/tool-use-id>\n[\s\S]*<\/task-notification>\s*$/
export const REPORT_END = '</task-notification>'

// Every string the model reads. The tool names are literals in register.ts.
export const TEXTS = {
  recallDescription: [
    'Returns the original text of a tool output hidden at compaction (a result that starts with "[Output hidden at compaction"), or of the work a note condensed (a note that starts with "[Condensed by the assistant").',
    `Pass its id; lines are numbered from 1. Without pattern or offset it returns the first ${DEFAULT_LIMIT} lines and the line count.`,
    `A reply holds at most ${MAX_REPLY_CHARS} chars and its last line says how to read on. With pattern, a matching line shows ${MATCH_CHARS} chars around the match.`,
  ].join(' '),
  recallInputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The id from the hidden-output message or from a note.' },
      pattern: { type: 'string', description: 'A JavaScript regular expression; only matching lines come back.' },
      offset: { type: 'integer', minimum: 1, description: 'First line to read or search from, 1-based.' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Lines to return (default ${DEFAULT_LIMIT}); with pattern, matches (default ${DEFAULT_MATCHES}).` },
      char_offset: { type: 'integer', minimum: 0, description: 'Without pattern: character of the offset line to start at, 0-based, for a long line.' },
    },
    required: ['id'],
  },
  hideDescription:
    'Queues a tidy-up of the context until the session is idle: finished work and dead ends become short notes of your own, old large tool outputs become stubs, and recall brings any original back. It rewrites the prompt cache once: call it only when the context is large and much of it is done with.',
  hideInputSchema: { type: 'object', properties: { keep: { type: 'string', description: 'What must stay word for word.' } } },
  queuedText: 'Queued: the tidy-up runs when the session is idle.',
  subagentDeniedText: 'hide works in the main conversation only',
  editingRefusedText: 'hide is off for this session: this account does not let the mod edit the history',
  stubPrefix: '[Output hidden at compaction',
  buildStub: ({ size, tool, head, id }: { size: number; tool: string; head: string; id: string }) => `[Output hidden at compaction: ${size} chars from ${tool} "${head}". Read it back with recall, id ${id}.]`,
  contextLinePattern: /\n\[context: \d+k of \d+k tokens\]$/,
  buildContextLine: (tokens: number, window: number) => `[context: ${kilo(tokens)}k of ${kilo(window)}k tokens]`,
  // What a unit of the history is called in the list; `openStep` has an unpaired call or result.
  kinds: { step: 'step', openStep: 'fixed step', user: 'user', report: 'report', note: 'note', state: 'state' },
  // The whole header line of a note row; the two groups are the ids of the first and the last call or report it replaced.
  notePattern: /^\[Condensed by the assistant: my own note about my earlier work, not the user's words\. Originals: recall id ([^\s.]+)\.\.([^\s.]+)\.\]\n/,
  buildNote: ({ id, note }: { id: string; note: string }) => `[Condensed by the assistant: my own note about my earlier work, not the user's words. Originals: recall id ${id}.]\n${note}`,
  // The whole header line of a state note.
  stateHeader: STATE_HEADER,
  buildState: (state: string) => `${STATE_HEADER}\n${state}`,
  // The lines of a recalled stretch of work.
  textLabel: '[assistant]',
  reportLabel: '[task report]',
  buildCallLabel: (tool: string) => `[call ${tool}]`,
  buildResultLabel: (tool: string, isError: boolean) => `[${isError ? 'error' : 'result'} of ${tool}]`,
  buildForkPrompt: (rows: { number: number; kind: string; size: number; label: string }[], guidance?: string) =>
    [
      'The conversation is being compacted. You choose which parts of your own work stay in it word for word and which a short note replaces. Think it through.',
      'You have no tools here. Reply with one JSON object and nothing else.',
      'Units, oldest first (number | kind | size | content):',
      ...rows.map(row => `${row.number} | ${row.kind} | ${row.size} chars | ${row.label}`),
      '',
      'Cut finished subtasks, dead ends and superseded attempts. A note says what was tried, what came out and why, with the exact names, numbers, paths and decisions that later work needs. Leave the work in progress uncut. User units stay where they are, so do not repeat their words; user messages that came while you worked stay too, though not listed.',
      'A report is the result of a background task you started, not the user\'s words. Cut the finished ones you have already used, and keep in the note the findings and decisions that later work needs. A report that came while you worked is not listed either and leaves with the step before it when that is cut, so put its findings in the note.',
      '"cuts": ranges of units, both ends included, each replaced by its note, shorter than what it replaces. A range holds a step, a note or a report, never a fixed step; ranges do not overlap. Cutting an earlier note folds it into the new one.',
      `"hide": steps outside the cuts whose outputs over ${MIN_OUTPUT_CHARS} chars can become stubs.`,
      '"state": the current goal, the open hypothesis and why, the next step.',
      'If the history is still too large afterwards, all of it may be summarized.',
      ...(guidance === undefined ? [] : [`Guidance on what to keep: ${guidance}`]),
      'Answer in this shape: {"cuts":[{"from":1,"to":2,"note":"..."}],"hide":[3],"state":"..."}',
    ].join('\n'),
  rangeFooter: (start: number, last: number, total: number, nextLine?: number) =>
    `[lines ${start}-${last} of ${total}. ${nextLine === undefined ? 'End of output.' : `Pass offset=${nextLine} to read on.`}]`,
  partFooter: (line: number, from: number, to: number, length: number) => `[line ${line}, chars ${from}-${to - 1} of ${length}. Pass offset=${line} char_offset=${to} to read on.]`,
  matchesFooter: (shown: number, count: number, start: number, end: number, nextOffset?: number) =>
    `[${shown} of ${count} matching lines, searched lines ${start}-${end}.${nextOffset === undefined ? '' : ` Pass offset=${nextOffset} to see the rest, or narrow the pattern.`}]`,
  buildPartLabel: (line: number, from: number) => `${line} (from char ${from})`,
  buildSpanLabel: (line: number, from: number, to: number, length: number) => `${line} (chars ${from}-${to} of ${length})`,
  // The error texts of the recall tool: the model reads them as the tool's answer.
  errors: {
    idRequired: 'id is required: the one from the hidden-output message or from a note',
    patternType: 'pattern must be a string',
    wholeNumber: (field: string, minimum: number) => `${field} must be a whole number from ${minimum}`,
    partWithPattern: 'char_offset reads a part of a line and does not go with pattern',
    offsetPastEnd: (offset: number, total: number) => `offset ${offset} is past the last line (${total} lines)`,
    partPastEnd: (partStart: number, line: number, length: number) => `char_offset ${partStart} is past the end of line ${line} (${length} chars)`,
    badPattern: 'pattern is not a valid JavaScript regular expression',
    notFound: (id: string, scan?: Scan) =>
      `no original tool result with id ${id} is in ${scan === undefined ? 'the transcript' : `the first ${scan.scannedMiB} MiB of the transcript (${scan.totalMiB} MiB in all)`}`,
    noteNotFound: (id: string, scan?: Scan) =>
      `the work behind note ${id} was not found in ${scan === undefined ? 'the transcript' : `the first ${scan.scannedMiB} MiB of the transcript (${scan.totalMiB} MiB in all)`}`,
    noTranscript: 'this session keeps no transcript file',
    failed: (detail: string) => `recall failed: ${detail}`,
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

// The id of a row that is one notification and nothing else: task ids and call ids repeat, their pair does not.
export function getReportId(text: string): string | undefined {
  const match = REPORT_PATTERN.exec(text)
  // A second closing tag means words or another notification may stand between the two.
  if (match === null || text.indexOf(REPORT_END) !== text.lastIndexOf(REPORT_END)) return undefined

  return `${match[1]}@${match[2]}`
}

// The call a recall end names: a call id as it is, a report id `<task-id>@<tool-use-id>` by its second half.
export function getCallId(id: string): string {
  return id.slice(id.lastIndexOf('@') + 1)
}
