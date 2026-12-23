import { expect, test } from 'claude-code/testing'
import { ANY_CONTEXT_LINE_PATTERN, isStateText, isStubText, matchNote, PROFILES } from './profiles'
import { collectProfileTexts, findSharedText } from './test-support'

const { a, b } = PROFILES
const stubFields = { size: 5000, tool: 'Bash', head: 'cmd 1', id: 't1' }
const rows = [{ number: 1, kind: 'step', size: 5000, label: 'Bash "cmd 1"' }]

test('profiles: every model-facing text differs between a and b, field for field', () => {
  const textsA = collectProfileTexts(a)
  const textsB = collectProfileTexts(b)

  expect(Object.keys(textsB)).toEqual(Object.keys(textsA))
  for (const [name, text] of Object.entries(textsA)) {
    expect([name, textsB[name] === text]).toEqual([name, false])
  }
})

test('profiles: an error text that the check does not list fails it', () => {
  expect(() => collectProfileTexts({ ...a, errors: { ...a.errors, unlisted: 'text' } as any })).toThrow('unlisted')
})

test('profiles: a and b use different wording in everything the model reads', () => {
  expect(findSharedText(a, b)).toEqual([])
})

test('profiles: the tool input field names differ too, and each schema is built from its own', () => {
  const namesA = [...Object.values(a.fields), a.keepField]
  const namesB = [...Object.values(b.fields), b.keepField]

  expect(namesA.filter(name => namesB.includes(name))).toEqual([])
  for (const profile of [a, b]) {
    const schema = profile.recallInputSchema as { properties: Record<string, unknown>; required: string[] }

    expect(Object.keys(schema.properties)).toEqual(Object.values(profile.fields))
    expect(schema.required).toEqual([profile.fields.id])
    expect(Object.keys((profile.hideInputSchema as { properties: Record<string, unknown> }).properties)).toEqual([profile.keepField])
  }
})

test('profiles: the stub starts with its own prefix and every profile recognizes every stub', () => {
  for (const profile of [a, b]) {
    const stub = profile.buildStub(stubFields)

    expect(stub.startsWith(profile.stubPrefix)).toBe(true)
    expect(stub).toContain('t1')
    expect(isStubText(stub)).toBe(true)
  }
  expect(isStubText('plain output')).toBe(false)
})

test('profiles: the context line of each profile ends the text after a line break and is stripped as a whole', () => {
  for (const profile of [a, b]) {
    const line = profile.buildContextLine(95_000, 200_000)

    expect(profile.contextLinePattern.test(`out\n${line}`)).toBe(true)
    expect(`out\n${line}`.replace(ANY_CONTEXT_LINE_PATTERN, '')).toBe('out')
    expect(`see ${line}`.replace(ANY_CONTEXT_LINE_PATTERN, '')).toBe(`see ${line}`)
  }
  expect(a.buildContextLine(95_000, 200_000)).toBe('[context: 95k of 200k tokens]')
})

test('profiles: the fork prompt of each profile names its own reply keys and the row', () => {
  expect(a.buildForkPrompt(rows)).toContain('1 | step | 5000 chars | Bash "cmd 1"')
  expect(b.buildForkPrompt(rows)).toContain('#1 step, 5000ch: Bash "cmd 1"')
  expect(a.buildForkPrompt(rows, 'the plan')).toContain('Guidance on what to keep: the plan')
  expect(b.buildForkPrompt(rows, 'the plan')).toContain('Also keep: the plan')
  for (const profile of [a, b]) {
    for (const key of Object.values(profile.replyKeys)) expect(profile.buildForkPrompt(rows)).toContain(`"${key}"`)
  }
})

test('profiles: both ids of a note read back, and a state note is known by its whole header line only', () => {
  for (const profile of [a, b]) {
    const note = profile.buildNote({ id: 'toolu_01A..toolu_01B', note: 'body' })
    const match = profile.notePattern.exec(note)

    expect([match?.[1], match?.[2]]).toEqual(['toolu_01A', 'toolu_01B'])
    expect(matchNote(note)?.[1]).toBe('toolu_01A')
    expect(profile.notePattern.test(`see ${note}`)).toBe(false)
    expect(matchNote(`${note.slice(0, 24)}: recall id a..b.]\nbody`)).toBeUndefined()
    expect(isStateText(profile.buildState('body'))).toBe(true)
    expect(isStateText(`${profile.stateHeader.slice(0, 22)}] body`)).toBe(false)
    expect(isStateText(`${profile.stateHeader} and more`)).toBe(false)
    expect(isStubText(note)).toBe(false)
  }
})
