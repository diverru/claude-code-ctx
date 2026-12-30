import { expect, test } from 'claude-code/testing'
import { ANY_CONTEXT_LINE_PATTERN, getCallId, getReportId, isStateText, isStubText, matchNote, TEXTS } from './texts'

const rows = [{ number: 1, kind: 'step', size: 5000, label: 'Bash "cmd 1"' }]

// What sessions of earlier versions hold in their transcripts.
const EARLIER_STUB = '[Trimmed output from Bash "cmd 1", 5000 chars. read_saved key=t1 restores it.]'
const EARLIER_LINE = '[ctx 95k/200k]'
const EARLIER_NOTE =
  '[Self-summary of completed steps. I, the model, wrote this; no person typed it. Full record: read_saved key=toolu_01A..toolu_01B.]\nbody'
const EARLIER_STATE_HEADER = '[Status right now, jotted by the model for itself while history was folded. Not a message from a person.]'

test('texts: the stub starts with its prefix, and a stub of an earlier format is one too', () => {
  const stub = TEXTS.buildStub({ size: 5000, tool: 'Bash', head: 'cmd 1', id: 't1' })

  expect(stub.startsWith(TEXTS.stubPrefix)).toBe(true)
  expect(stub).toContain('t1')
  expect(isStubText(stub)).toBe(true)
  expect(isStubText(EARLIER_STUB)).toBe(true)
  expect(isStubText('plain output')).toBe(false)
})

test('texts: a context line of either format ends the text after a line break and is stripped as a whole', () => {
  const line = TEXTS.buildContextLine(95_000, 200_000)

  expect(line).toBe('[context: 95k of 200k tokens]')
  expect(TEXTS.contextLinePattern.test(`out\n${line}`)).toBe(true)
  for (const each of [line, EARLIER_LINE]) {
    expect(`out\n${each}`.replace(ANY_CONTEXT_LINE_PATTERN, '')).toBe('out')
    expect(`see ${each}`.replace(ANY_CONTEXT_LINE_PATTERN, '')).toBe(`see ${each}`)
  }
})

test('texts: the fork prompt names the row, the guidance and the reply keys', () => {
  expect(TEXTS.buildForkPrompt(rows)).toContain('1 | step | 5000 chars | Bash "cmd 1"')
  expect(TEXTS.buildForkPrompt(rows, 'the plan')).toContain('Guidance on what to keep: the plan')
  for (const key of ['cuts', 'from', 'to', 'note', 'hide', 'state']) expect(TEXTS.buildForkPrompt(rows)).toContain(`"${key}"`)
})

test('texts: both ids of a note read back, in either format', () => {
  const note = TEXTS.buildNote({ id: 'toolu_01A..toolu_01B', note: 'body' })

  for (const each of [note, EARLIER_NOTE]) {
    const match = matchNote(each)

    expect([match?.[1], match?.[2]]).toEqual(['toolu_01A', 'toolu_01B'])
    expect(matchNote(`see ${each}`)).toBeUndefined()
    expect(matchNote(`${each.slice(0, 24)}: recall id a..b.]\nbody`)).toBeUndefined()
    expect(isStubText(each)).toBe(false)
  }
})

test('texts: a state note of either format is known by its whole header line only', () => {
  expect(isStateText(TEXTS.buildState('body'))).toBe(true)
  expect(isStateText(`${EARLIER_STATE_HEADER}\nbody`)).toBe(true)
  for (const header of [TEXTS.stateHeader, EARLIER_STATE_HEADER]) {
    expect(isStateText(`${header.slice(0, 22)}] body`)).toBe(false)
    expect(isStateText(`${header} and more`)).toBe(false)
  }
})

test('texts: a report is one whole notification with both ids', () => {
  const report = '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>toolu_a</tool-use-id>\n<result>done</result>\n</task-notification>'

  expect(getReportId(report)).toBe('a1@toolu_a')
  expect(getReportId(`${report}\n`)).toBe('a1@toolu_a')
  for (const other of [` ${report}`, `${report} and?`, `${report}\n${report}`, report.replace('a1', 'a 1'), report.replace('toolu_a', 'toolu<a'), report.replace('toolu_a', 'toolu@a')]) {
    expect(getReportId(other)).toBeUndefined()
  }
})

test('texts: the call of a report id is what follows its last at sign, a call id is its own', () => {
  const report = '<task-notification>\n<task-id>worker@team</task-id>\n<tool-use-id>toolu_a</tool-use-id>\n</task-notification>'

  expect(getReportId(report)).toBe('worker@team@toolu_a')
  expect(getCallId('worker@team@toolu_a')).toBe('toolu_a')
  expect(getCallId('toolu_1')).toBe('toolu_1')
})
