import { expect, test } from 'claude-code/testing'
import { DATA_DIRECTORY, engine, LEDGER_DIRECTORY, LEDGER_PATH, SESSION_ID, startSession } from './test-support'

const TOOL = 'mcp__ctx__recall'
const ORIGINAL = Array.from({ length: 1000 }, (_item, index) => `line ${index + 1}${index % 100 === 49 ? ' ERROR' : ''}`).join('\n')

const row = (id: string, text: string) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })

// A transcript: an unrelated row, the stub row written by a compaction, then the original row.
const TRANSCRIPT = [
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'big1', name: 'Bash', input: {} }] } }),
  row('big1', '[Output hidden at compaction: 9 chars from Bash "x". Read it back with recall, id big1.]'),
  row('big1', ORIGINAL),
  row('other', 'small'),
].join('\n')

// Stands for the engine: the transcript file is served in byte ranges, as $.fs.read does.
function serve(on: any, transcript: string, path = '/t/session.jsonl', reportedSize?: number) {
  const stand = engine(on)
  on('session.info', () => ({ value: { transcriptPath: path } }))
  stand.put(path, transcript)
  if (reportedSize !== undefined) stand.sizes.set(path, reportedSize)

  return stand
}

const recall = ($: any, input: Record<string, unknown>) => $.tool.call({ tool: TOOL, ...input })

test('recall: the whole output starts with the first 400 lines and says how to read on', async ($, on) => {
  serve(on, TRANSCRIPT)
  const out = await recall($, { id: 'big1' })

  expect(out.isError).toBeUndefined()
  expect(out.result).toContain('1: line 1\n')
  expect(out.result).toContain('400: line 400\n')
  expect(out.result).not.toContain('401: ')
  expect(out.result).toContain('[lines 1-400 of 1000. Pass offset=401 to read on.]')
})

test('recall: a pattern returns matching lines with their numbers', async ($, on) => {
  serve(on, TRANSCRIPT)
  const out = await recall($, { id: 'big1', pattern: 'ERROR$' })

  expect(out.result).toContain('50: line 50 ERROR')
  expect(out.result).toContain('950: line 950 ERROR')
  expect(out.result).toContain('[10 of 10 matching lines')
})

test('recall: with a pattern, offset starts the search and limit caps the matches', async ($, on) => {
  serve(on, TRANSCRIPT)
  const out = await recall($, { id: 'big1', pattern: 'ERROR', offset: 100, limit: 2 })

  expect(out.result).toBe(
    '150: line 150 ERROR\n250: line 250 ERROR\n[2 of 9 matching lines, searched lines 100-1000. Pass offset=251 to see the rest, or narrow the pattern.]',
  )
})

test('recall: a match in a long line shows 300 chars from a little before it, with the line length', async ($, on) => {
  const line = `${'a'.repeat(500)}NEEDLE${'b'.repeat(1000)}`
  serve(on, [row('wide', `first\n${line}`)].join('\n'))
  const out = await recall($, { id: 'wide', pattern: 'NEEDLE' })

  expect(out.result).toBe(`2 (chars 460-759 of 1506): ${'a'.repeat(40)}NEEDLE${'b'.repeat(254)}\n[1 of 1 matching lines, searched lines 1-2.]`)
})

test('recall: a long line is served in parts that join to the original', async ($, on) => {
  const line = 'x'.repeat(30000)
  serve(on, row('long', line))
  const first = await recall($, { id: 'long' })

  expect(first.result).toBe(`1: ${'x'.repeat(20000)}\n[line 1, chars 0-19999 of 30000. Pass offset=1 char_offset=20000 to read on.]`)

  const second = await recall($, { id: 'long', offset: 1, char_offset: 20000 })

  expect(second.result).toBe(`1 (from char 20000): ${'x'.repeat(10000)}\n[lines 1-1 of 1. End of output.]`)
})

// A row with its own content blocks, as the transcript stores a result that holds text and images.
const blockRow = (id: string, content: unknown[]) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } })

test('recall: the context line the mod appended is not part of the original text', async ($, on) => {
  serve(on, row('line', 'l1\nl2\n[context: 95k of 200k tokens]'))
  const out = await recall($, { id: 'line' })

  expect(out.result).toBe('1: l1\n2: l2\n[lines 1-2 of 2. End of output.]')
})

test('recall: an output that ends inline with the context text keeps it', async ($, on) => {
  serve(on, row('inline', 'see [context: 95k of 200k tokens]'))
  const out = await recall($, { id: 'inline' })

  expect(out.result).toBe('1: see [context: 95k of 200k tokens]\n[lines 1-1 of 1. End of output.]')
})

test('recall: array content joins the text blocks and skips the image blocks', async ($, on) => {
  serve(on, blockRow('mixed', [{ type: 'text', text: 'alpha' }, { type: 'image', source: { type: 'base64', data: 'AAAA' } }, { type: 'text', text: 'beta' }]))
  const out = await recall($, { id: 'mixed' })

  expect(out.result).toBe('1: alpha\n2: beta\n[lines 1-2 of 2. End of output.]')
})

test('recall: a target row on the last line without a trailing newline is found', async ($, on) => {
  serve(on, [row('first', 'one'), row('last', 'l1\nl2')].join('\n'))
  const out = await recall($, { id: 'last' })

  expect(out.result).toBe('1: l1\n2: l2\n[lines 1-2 of 2. End of output.]')
})

test('recall: a row across a 4 MiB chunk boundary with a split multi-byte character is found', async ($, on) => {
  const chunk = 4 * 1024 * 1024
  const target = row('wide', `${'\u20AC'.repeat(100)}\nsecond`)
  const euroStart = new TextEncoder().encode(target).indexOf(0xe2)
  const emptyPad = new TextEncoder().encode(row('pad', '')).length
  // The pad row and its newline end one byte into the first euro sign: the chunk cuts that character.
  const pad = row('pad', 'p'.repeat(chunk - 2 - euroStart - emptyPad))
  serve(on, `${pad}\n${target}`)
  const out = await recall($, { id: 'wide' })

  expect(out.result).toBe(`1: ${'\u20AC'.repeat(100)}\n2: second\n[lines 1-2 of 2. End of output.]`)
})

for (const [name, value] of [['offset', 0], ['offset', -1], ['offset', 1.5], ['limit', 0], ['limit', 1.5], ['char_offset', -1], ['char_offset', 1.5]] as const) {
  test(`recall: ${name} ${value} is refused`, async ($, on) => {
    serve(on, TRANSCRIPT)
    const out = await recall($, { id: 'big1', [name]: value })

    expect(out.deny).toContain(`${name} must be a whole number`)
  })
}

test('recall: char_offset at or past the end of the line is refused', async ($, on) => {
  serve(on, TRANSCRIPT)

  expect((await recall($, { id: 'big1', char_offset: 6 })).deny).toContain('past the end of line 1')
})

test('recall: a snippet of a line shorter than 300 chars is the whole line, even with the match past column 40', async ($, on) => {
  serve(on, row('short', `${'a'.repeat(80)}NEEDLE cd`))
  const out = await recall($, { id: 'short', pattern: 'NEEDLE' })

  expect(out.result).toBe(`1: ${'a'.repeat(80)}NEEDLE cd\n[1 of 1 matching lines, searched lines 1-1.]`)
})

test('recall: a match near the end of a long line keeps 300 chars, with the match inside', async ($, on) => {
  serve(on, row('tail', `${'a'.repeat(310)}NEEDLE`))
  const out = await recall($, { id: 'tail', pattern: 'NEEDLE' })

  expect(out.result).toBe(`1 (chars 16-315 of 316): ${'a'.repeat(294)}NEEDLE\n[1 of 1 matching lines, searched lines 1-1.]`)
})

test('recall: a not-found message says it searched the first 512 MiB of a larger transcript', async ($, on) => {
  serve(on, TRANSCRIPT, '/t/session.jsonl', 600 * 1024 * 1024)
  const out = await recall($, { id: 'nope' })

  expect(out.deny).toContain('no original tool result with id nope is in the first 512 MiB of the transcript (600 MiB in all)')
})

test('recall: a transcript that grew past the scan cap still gives a row from its start', async ($, on) => {
  serve(on, TRANSCRIPT, '/t/session.jsonl', 600 * 1024 * 1024)
  const out = await recall($, { id: 'big1', offset: 10, limit: 1 })

  expect(out.result).toContain('10: line 10')
})

test('recall: a part never ends inside an emoji, and the hint gives the real char_offset', async ($, on) => {
  serve(on, row('emoji', `${'x'.repeat(19999)}\u{1F600}${'y'.repeat(100)}`))
  const first = await recall($, { id: 'emoji' })

  expect(first.result).toBe(`1: ${'x'.repeat(19999)}\n[line 1, chars 0-19998 of 20101. Pass offset=1 char_offset=19999 to read on.]`)

  const second = await recall($, { id: 'emoji', offset: 1, char_offset: 19999 })

  expect(second.result).toBe(`1 (from char 19999): \u{1F600}${'y'.repeat(100)}\n[lines 1-1 of 1. End of output.]`)
})

test('recall: a snippet never ends inside an emoji', async ($, on) => {
  const atEnd = `${'a'.repeat(10)}NEEDLE${'b'.repeat(283)}\u{1F600}${'c'.repeat(50)}`
  serve(on, row('end', atEnd))
  const end = await recall($, { id: 'end', pattern: 'NEEDLE' })

  expect(end.result).toBe(`1 (chars 0-298 of 351): ${'a'.repeat(10)}NEEDLE${'b'.repeat(283)}\n[1 of 1 matching lines, searched lines 1-1.]`)
})

test('recall: a snippet never starts inside an emoji', async ($, on) => {
  const atStart = `${'z'.repeat(10)}\u{1F600}${'q'.repeat(39)}NEEDLE${'r'.repeat(260)}`
  serve(on, row('start', atStart))
  const start = await recall($, { id: 'start', pattern: 'NEEDLE' })

  expect(start.result).toBe(`1 (chars 12-310 of 317): ${'q'.repeat(39)}NEEDLE${'r'.repeat(254)}\n[1 of 1 matching lines, searched lines 1-1.]`)
})

test('recall: a snippet clamped to the line end keeps the match when the left edge splits an emoji', async ($, on) => {
  serve(on, row('edge', `\u{1F600}${'a'.repeat(297)}\u{1F680}`))
  const out = await recall($, { id: 'edge', pattern: "\u{1F680}" })

  expect(out.result).toBe(`1 (chars 2-300 of 301): ${'a'.repeat(297)}\u{1F680}\n[1 of 1 matching lines, searched lines 1-1.]`)
})

test('recall: the reply stops at the cap between lines and says where to read on', async ($, on) => {
  const lines = Array.from({ length: 10 }, (_item, index) => String(index).repeat(5000)).join('\n')
  serve(on, row('wide', lines))
  const out = await recall($, { id: 'wide' })

  expect(out.result).toContain('4: ')
  expect(out.result).not.toContain('5: ')
  expect(out.result).toContain('[lines 1-4 of 10. Pass offset=5 to read on.]')
})

test('recall: an offset and a limit return that range', async ($, on) => {
  serve(on, TRANSCRIPT)
  const out = await recall($, { id: 'big1', offset: 10, limit: 3 })

  expect(out.result).toBe('10: line 10\n11: line 11\n12: line 12\n[lines 10-12 of 1000. Pass offset=13 to read on.]')
})

test('recall: finds the row when the file is read in several chunks', async ($, on) => {
  const big = [row('pad', 'p'.repeat(5 * 1024 * 1024)), TRANSCRIPT].join('\n')
  serve(on, big)
  const out = await recall($, { id: 'big1', offset: 999 })

  expect(out.result).toContain('999: line 999\n1000: line 1000\n')
})

test('recall: an unknown id is an error result, not a throw', async ($, on) => {
  serve(on, TRANSCRIPT)
  const out = await recall($, { id: 'nope' })

  expect(out.deny).toContain('no original tool result with id nope')
})

test('recall: a stub only is not found', async ($, on) => {
  serve(on, TRANSCRIPT.split('\n').slice(0, 2).join('\n'))
  const out = await recall($, { id: 'big1' })

  expect(out.deny).toContain('no original tool result')
})

test('recall: bad input and a missing transcript are error results', async ($, on) => {
  serve(on, TRANSCRIPT)
  expect((await recall($, { id: 'big1', pattern: '(' })).deny).toContain('not a valid')
  expect((await recall($, { id: 'big1', offset: 5000 })).deny).toContain('past the last line')
  expect((await recall($, {})).deny).toContain('id is required')
  for (const [field, minimum] of [['offset', 1], ['limit', 1], ['char_offset', 0]] as const) {
    expect((await recall($, { id: 'big1', [field]: minimum - 1 })).deny).toBe(`${field} must be a whole number from ${minimum}`)
  }
  expect((await recall($, { id: 'big1', pattern: 'a', char_offset: 1 })).deny).toContain('does not go with pattern')
  })

test('recall: a session without a transcript file is an error result', async ($, on) => {
  serve(on, TRANSCRIPT, '')

  expect((await recall($, { id: 'big1' })).deny).toContain('no transcript')
})

test('recall: a stub of an earlier format and its context line are skipped too', async ($, on) => {
  const earlierStub = '[Trimmed output from Bash "x", 9 chars. read_saved key=big1 restores it.]'
  serve(on, [row('big1', earlierStub), row('big1', 'first\nsecond\n[ctx 95k/200k]')].join('\n'))
  const out = await recall($, { id: 'big1' })

  expect(out.result).toBe('1: first\n2: second\n[lines 1-2 of 2. End of output.]')
})

test('recall: each recall writes one ledger line with the returned size and no text', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const out = await recall($, { id: 'big1', offset: 10, limit: 3 })
  const lines = stand.ledger()

  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({ event: 'recall', sessionId: SESSION_ID, returnedChars: out.result.length })
  expect(Date.parse(lines[0].timestamp)).not.toBeNaN()
  expect(Object.keys(lines[0]).sort()).toEqual(['event', 'returnedChars', 'sessionId', 'timestamp'])
})

test('recall: the line names the compaction that left what was recalled', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  stand.sessionId = 'recall-of-compaction'
  const row = (at: string, ids: string[]) => ({ at, isStanding: true, isClosed: true, hidden: 1, savedChars: 9000, later: {}, ids })
  // The last one is a precompute over the same output: it installed nothing.
  const compactions = [row('2026-01-01T10:00:00.000Z', ['big1']), row('2026-01-01T11:00:00.000Z', ['other']), { ...row('2026-01-01T12:00:00.000Z', ['big1']), isStanding: false }]
  stand.put(`${DATA_DIRECTORY}/totals/recall-of-compaction.json`, JSON.stringify({ sessionId: 'recall-of-compaction', days: {}, compactions }))
  await recall($, { id: 'big1', offset: 1, limit: 1 })

  expect(JSON.parse(stand.files.get(`${LEDGER_DIRECTORY}/recall-of-compaction.jsonl`)!)).toMatchObject({ event: 'recall', compactionAt: '2026-01-01T10:00:00.000Z' })
})

test('recall: a failed recall writes no ledger line', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  await recall($, { id: 'nope' })

  expect(stand.ledger()).toHaveLength(0)
})

test('recall: a ledger that cannot be written never breaks the recall', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  stand.failWrites = true
  const out = await recall($, { id: 'big1', offset: 10, limit: 1 })

  expect(out.result).toContain('10: line 10')
  expect(stand.files.has(LEDGER_PATH)).toBe(false)
})

test('recall: a ledger that cannot be read or has no data folder never breaks the recall', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  stand.hookEnv = {}
  const out = await recall($, { id: 'big1', offset: 10, limit: 1 })

  expect(out.result).toContain('10: line 10')
})

test('recall: the ledger is one file per session, and recalls that overlap all land in it', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  await Promise.all([1, 2, 3, 4].map(offset => recall($, { id: 'big1', offset, limit: 1 })))

  expect([...stand.files.keys()].filter(path => path.startsWith(`${LEDGER_DIRECTORY}/`))).toEqual([LEDGER_PATH])
  expect(stand.ledger()).toHaveLength(4)
})

test('session start: session ledger files untouched for 180 days are removed, newer ones and other files stay', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const day = 24 * 60 * 60 * 1000
  stand.put(`${LEDGER_DIRECTORY}/old.jsonl`, '{}\n', Date.now() - 181 * day)
  stand.put(`${LEDGER_DIRECTORY}/recent.jsonl`, '{}\n', Date.now() - 179 * day)
  stand.put(`${LEDGER_DIRECTORY}/notes.txt`, 'keep', Date.now() - 400 * day)
  stand.put(`${DATA_DIRECTORY}/accounts.json`, '{}', Date.now() - 400 * day)
  await startSession($, on)

  expect(stand.files.has(`${LEDGER_DIRECTORY}/old.jsonl`)).toBe(false)
  expect(stand.files.has(`${LEDGER_DIRECTORY}/recent.jsonl`)).toBe(true)
  expect(stand.files.has(`${LEDGER_DIRECTORY}/notes.txt`)).toBe(true)
  expect(stand.files.has(`${DATA_DIRECTORY}/accounts.json`)).toBe(true)
})

test('ledger: a line that would take the file over 3 MiB opens the next part, and later lines follow there', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const full = `${'x'.repeat(3 * 1024 * 1024 - 40)}\n`
  stand.put(LEDGER_PATH, full)
  await recall($, { id: 'big1', offset: 1, limit: 1 })
  await recall($, { id: 'big1', offset: 2, limit: 1 })
  const second = `${LEDGER_DIRECTORY}/sess-1.2.jsonl`

  expect(stand.files.get(LEDGER_PATH)).toBe(full)
  expect(stand.files.get(second)!.split('\n').filter(line => line !== '').map(line => JSON.parse(line).event)).toEqual(['recall', 'recall'])
  expect([...stand.files.keys()].filter(path => path.startsWith(`${LEDGER_DIRECTORY}/`)).sort()).toEqual([second, LEDGER_PATH])
})

test('ledger: a third part follows a second that is full', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  stand.put(LEDGER_PATH, 'a\n')
  stand.put(`${LEDGER_DIRECTORY}/sess-1.2.jsonl`, `${'x'.repeat(3 * 1024 * 1024 - 40)}\n`)
  await recall($, { id: 'big1', offset: 1, limit: 1 })

  expect(stand.files.get(LEDGER_PATH)).toBe('a\n')
  expect(JSON.parse(stand.files.get(`${LEDGER_DIRECTORY}/sess-1.3.jsonl`)!).event).toBe('recall')
})

test('session start: a file that was touched after the listing is not removed', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const path = `${LEDGER_DIRECTORY}/revived.jsonl`
  stand.put(path, '{}\n', Date.now() - 400 * 24 * 60 * 60 * 1000)
  stand.afterList = () => stand.put(path, '{}\n{}\n')
  await startSession($, on)

  expect(stand.files.has(path)).toBe(true)
})

test('session start: a file written between its fresh stat and its removal is not removed', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const path = `${LEDGER_DIRECTORY}/racing.jsonl`
  const old = Date.now() - 400 * 24 * 60 * 60 * 1000
  stand.put(path, '{}\n', old)
  stand.afterStat = changed => {
    if (changed === path) stand.put(path, '{}\n{}\n', old)
  }
  await startSession($, on)

  expect(stand.files.get(path)).toBe('{}\n{}\n')
})

test('session start: a file whose version the engine does not tell is left alone', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const path = `${LEDGER_DIRECTORY}/unversioned.jsonl`
  stand.put(path, '{}\n', Date.now() - 400 * 24 * 60 * 60 * 1000)
  stand.hideVersions = true
  await startSession($, on)

  expect(stand.files.has(path)).toBe(true)
})

test('session start: the parts of an old session are removed with the session', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const old = Date.now() - 400 * 24 * 60 * 60 * 1000
  stand.put(LEDGER_PATH, '{}\n', old)
  stand.put(`${LEDGER_DIRECTORY}/sess-1.2.jsonl`, '{}\n', old)
  await startSession($, on)

  expect([...stand.files.keys()].filter(path => path.startsWith(`${LEDGER_DIRECTORY}/`))).toEqual([])
})

test('session start: a ledger folder that cannot be listed or a file that cannot be removed does not stop the start', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  stand.put(`${LEDGER_DIRECTORY}/old.jsonl`, '{}\n', Date.now() - 400 * 24 * 60 * 60 * 1000)
  stand.failRemoves = true
  const { specs } = await startSession($, on)

  expect(specs).toHaveLength(2)
})

// A recalled cut: the transcript rows of the steps a note condensed, as text.
type TranscriptBlock = Record<string, unknown>
const entry = (type: 'assistant' | 'user', uuid: string, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, uuid, ...extra, message: { role: type, content } })
const said = (uuid: string, text: string, extra?: Record<string, unknown>) => entry('assistant', uuid, [{ type: 'text', text }], extra)
const ran = (uuid: string, id: string, input: TranscriptBlock, name = 'Bash') => entry('assistant', uuid, [{ type: 'tool_use', id, name, input }])
const answered = (uuid: string, id: string, content: unknown, extra: TranscriptBlock = {}) => entry('user', uuid, [{ type: 'tool_result', tool_use_id: id, content, ...extra }])

const WORK = [
  said('u0', 'an unrelated earlier reply'),
  entry('user', 'u1', 'start'),
  entry('assistant', 'u2', [{ type: 'thinking', thinking: 'secret thought' }]),
  said('u3', 'I will try the cache.'),
  ran('u4', 'toolu_1', { command: 'npm test\nnpm run lint', timeout: 5 }),
  answered('u5', 'toolu_1', 'two failures\n[context: 95k of 200k tokens]'),
  JSON.stringify({ type: 'system', uuid: 'u6', content: 'note about toolu_1' }),
  said('side', 'a subagent says', { isSidechain: true }),
  entry('user', 'u7', 'no, try the other way'),
  said('u8', 'Reading both.'),
  ran('u9', 'toolu_2', { file_path: '/a' }, 'Read'),
  ran('u10', 'toolu_3', { file_path: '/b' }, 'Read'),
  answered('u11', 'toolu_3', [{ type: 'text', text: 'b holds it' }], { is_error: true }),
  answered('u12', 'toolu_2', 'a holds nothing'),
  said('u13', 'The next step begins here.'),
  ran('u14', 'toolu_4', { command: 'ls' }),
  answered('u15', 'toolu_4', 'out of the cut'),
  // Written again after a compaction: the same rows, then a stubbed copy of a result under a new row.
  said('u3', 'I will try the cache.'),
  ran('u4', 'toolu_1', { command: 'npm test\nnpm run lint', timeout: 5 }),
  answered('u16', 'toolu_1', '[Output hidden at compaction: 9 chars from Bash "x". Read it back with recall, id toolu_1.]'),
].join('\n')

const CUT_TEXT = [
  '[assistant]',
  'I will try the cache.',
  '[call Bash]',
  'command: npm test',
  'npm run lint',
  'timeout: 5',
  '[result of Bash]',
  'two failures',
  '[assistant]',
  'Reading both.',
  '[call Read]',
  'file_path: /a',
  '[call Read]',
  'file_path: /b',
  '[error of Read]',
  'b holds it',
  '[result of Read]',
  'a holds nothing',
]

const numbered = (lines: string[]) => lines.map((line, index) => `${index + 1}: ${line}`).join('\n')

test('recall: a cut reads as its steps, without thinking, user words, sidechains or later copies', async ($, on) => {
  serve(on, WORK)
  const out = await recall($, { id: 'toolu_1..toolu_3' })

  expect(out.result).toBe(`${numbered(CUT_TEXT)}\n[lines 1-18 of 18. End of output.]`)
})

test('recall: a cut pages and searches like an output', async ($, on) => {
  serve(on, WORK)
  const found = await recall($, { id: 'toolu_1..toolu_3', pattern: 'holds' })
  const range = await recall($, { id: 'toolu_1..toolu_3', offset: 4, limit: 2 })

  expect(found.result).toBe('16: b holds it\n18: a holds nothing\n[2 of 2 matching lines, searched lines 1-18.]')
  expect(range.result).toBe('4: command: npm test\n5: npm run lint\n[lines 4-5 of 18. Pass offset=6 to read on.]')
})

// A compaction writes the kept rows again under fresh uuids; the reply id of a row stays.
const replied = (uuid: string, id: string, block: TranscriptBlock) => JSON.stringify({ type: 'assistant', uuid, message: { id, role: 'assistant', content: [block] } })
const textBlock = (text: string) => ({ type: 'text', text })
const callBlock = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } })
const kept = (suffix: string) => [
  replied(`a1${suffix}`, 'm1', textBlock('Trying the cache.')),
  replied(`a2${suffix}`, 'm1', callBlock('toolu_1', 'one')),
  answered(`r1${suffix}`, 'toolu_1', 'first'),
  replied(`a3${suffix}`, 'm2', textBlock('Done.')),
  replied(`a4${suffix}`, 'm2', callBlock('toolu_2', 'two')),
  answered(`r2${suffix}`, 'toolu_2', 'second'),
]

test('recall: prose written again after a compaction reads once, equal texts of two replies both stay', async ($, on) => {
  const transcript = [
    ...kept(''),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary' }),
    ...kept('-copy'),
    replied('a5', 'm3', textBlock('Done.')),
    replied('a6', 'm3', callBlock('toolu_3', 'three')),
    answered('r3', 'toolu_3', 'third'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_3' })
  const call = (command: string, result: string) => ['[call Bash]', `command: ${command}`, '[result of Bash]', result]
  const lines = ['[assistant]', 'Trying the cache.', ...call('one', 'first'), '[assistant]', 'Done.', ...call('two', 'second'), '[assistant]', 'Done.', ...call('three', 'third')]

  expect(out.result).toBe(`${numbered(lines)}\n[lines 1-${lines.length} of ${lines.length}. End of output.]`)
})

test('recall: a step from before the stretch, written again inside it, is left out with its stubbed output', async ($, on) => {
  const earlier = (suffix: string, output: string) => [
    replied(`p1${suffix}`, 'm0', textBlock('Before the stretch.')),
    replied(`p2${suffix}`, 'm0', callBlock('toolu_0', 'zero')),
    answered(`p3${suffix}`, 'toolu_0', output),
  ]
  const inside = (suffix: string) => [replied(`a1${suffix}`, 'm1', textBlock('Now one.')), replied(`a2${suffix}`, 'm1', callBlock('toolu_1', 'one')), answered(`r1${suffix}`, 'toolu_1', 'first')]
  const transcript = [
    ...earlier('', 'zero output'),
    ...inside(''),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary' }),
    ...earlier('-copy', '[Output hidden at compaction: 11 chars from Bash "zero". Read it back with recall, id toolu_0.]'),
    ...inside('-copy'),
    replied('a3', 'm2', textBlock('Then two.')),
    replied('a4', 'm2', callBlock('toolu_2', 'two')),
    answered('r2', 'toolu_2', 'second'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_2' })
  const lines = ['[assistant]', 'Now one.', '[call Bash]', 'command: one', '[result of Bash]', 'first', '[assistant]', 'Then two.', '[call Bash]', 'command: two', '[result of Bash]', 'second']

  expect(out.result).toBe(`${numbered(lines)}\n[lines 1-12 of 12. End of output.]`)
})

test('recall: an earlier call whose input holds a row type of its own is still known as earlier', async ($, on) => {
  const earlier = (suffix: string) => [
    replied(`p1${suffix}`, 'm0', { type: 'tool_use', id: 'toolu_0', name: 'Bash', input: { type: 'progress' } }),
    answered(`p2${suffix}`, 'toolu_0', 'zero output'),
  ]
  const transcript = [
    ...earlier(''),
    replied('a1', 'm1', callBlock('toolu_1', 'one')),
    answered('r1', 'toolu_1', 'first'),
    ...earlier('-copy'),
    replied('a2', 'm2', callBlock('toolu_2', 'two')),
    answered('r2', 'toolu_2', 'second'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_2' })

  expect(out.result).not.toContain('zero output')
  expect(out.result).toContain('[lines 1-8 of 8. End of output.]')
})

test('recall: a stretch from the later half of a reply leaves out what that reply wrote before it', async ($, on) => {
  const halves = (suffix: string) => [
    replied(`a1${suffix}`, 'm1', textBlock('First half.')),
    replied(`a2${suffix}`, 'm1', callBlock('toolu_1', 'one')),
    answered(`r1${suffix}`, 'toolu_1', 'first'),
    replied(`a3${suffix}`, 'm1', textBlock('Second half.')),
    replied(`a4${suffix}`, 'm1', callBlock('toolu_2', 'two')),
    answered(`r2${suffix}`, 'toolu_2', 'second'),
  ]
  const transcript = [...halves(''), ...halves('-copy'), replied('a5', 'm2', callBlock('toolu_3', 'three')), answered('r3', 'toolu_3', 'third')].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_2..toolu_3' })
  const lines = ['[assistant]', 'Second half.', '[call Bash]', 'command: two', '[result of Bash]', 'second', '[call Bash]', 'command: three', '[result of Bash]', 'third']

  expect(out.result).toBe(`${numbered(lines)}\n[lines 1-10 of 10. End of output.]`)
})

test('recall: progress and snapshot rows before the first call do not push its text out', async ($, on) => {
  const noise = Array.from({ length: 40 }, (_item, index) =>
    JSON.stringify(index % 2 === 0 ? { type: 'progress', uuid: `g${index}`, data: { message: { type: 'user' } } } : { type: 'file-history-snapshot', messageId: `s${index}` }),
  )
  serve(on, [replied('a1', 'm1', textBlock('Now one.')), ...noise, replied('a2', 'm1', callBlock('toolu_1', 'one')), answered('r1', 'toolu_1', 'first')].join('\n'))
  const out = await recall($, { id: 'toolu_1..toolu_1' })

  expect(out.result).toBe(`${numbered(['[assistant]', 'Now one.', '[call Bash]', 'command: one', '[result of Bash]', 'first'])}\n[lines 1-6 of 6. End of output.]`)
})

test('recall: a merged cut spans from the older note to the newer step', async ($, on) => {
  const transcript = [
    ran('u1', 'toolu_1', { command: 'one' }),
    answered('u2', 'toolu_1', 'first'),
    entry('user', 'u3', 'go on'),
    // The first compaction: the note row and the rows that stayed.
    entry('user', 'u4', '[Condensed by the assistant: my own note about my earlier work, not the user\'s words. Originals: recall id toolu_1..toolu_1.]\nran one'),
    entry('user', 'u3', 'go on'),
    ran('u5', 'toolu_2', { command: 'two' }),
    answered('u6', 'toolu_2', 'second'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_2' })

  expect(out.result).toContain(numbered(['[call Bash]', 'command: one', '[result of Bash]', 'first', '[call Bash]', 'command: two', '[result of Bash]', 'second']))
})

test('recall: a cut whose last call has no result in the transcript is not found', async ($, on) => {
  serve(on, WORK)

  expect((await recall($, { id: 'toolu_1..toolu_9' })).deny).toBe('the work behind note toolu_1..toolu_9 was not found in the transcript')
  expect((await recall($, { id: 'toolu_9..toolu_3' })).deny).toContain('the work behind note toolu_9..toolu_3')
})

test('recall: a result in a cut of an earlier format session reads without its context line', async ($, on) => {
  serve(on, [ran('u1', 'toolu_1', { command: 'one' }), answered('u2', 'toolu_1', 'first\n[ctx 95k/200k]')].join('\n'))
  const out = await recall($, { id: 'toolu_1..toolu_1' })

  expect(out.result).toBe(`${numbered(['[call Bash]', 'command: one', '[result of Bash]', 'first'])}\n[lines 1-4 of 4. End of output.]`)
})

// Task reports are user rows whose content is the notification as a string.
const notification = (task: string, toolUse: string) =>
  `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${toolUse}</tool-use-id>\n<status>completed</status>\n<result>found by ${task}</result>\n</task-notification>`
const reported = (uuid: string, task: string, toolUse: string) => entry('user', uuid, notification(task, toolUse))
const reportLines = (task: string, toolUse: string) => ['[task report]', ...notification(task, toolUse).split('\n')]
const wholeReply = (lines: string[]) => `${numbered(lines)}\n[lines 1-${lines.length} of ${lines.length}. End of output.]`
const ranLines = (command: string) => ['[call Bash]', `command: ${command}`]
const gaveLines = (result: string) => ['[result of Bash]', result]
const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary' })

test('recall: reports of the stretch read in order, once each, without those from before it or user words', async ($, on) => {
  const inside = (suffix: string) => [
    replied(`a1${suffix}`, 'm1', callBlock('toolu_1', 'one')),
    answered(`r1${suffix}`, 'toolu_1', 'first'),
    reported(`n1${suffix}`, 'a1', 'toolu_a'),
    entry('user', `u1${suffix}`, 'go on'),
    reported(`n2${suffix}`, 'a1', 'toolu_b'),
  ]
  const transcript = [
    reported('n0', 'a0', 'toolu_z'),
    ...inside(''),
    boundary,
    // Written again after the compaction: the report from before the stretch and two rows inside it.
    reported('n0-copy', 'a0', 'toolu_z'),
    ...inside('-copy'),
    replied('a2', 'm2', callBlock('toolu_2', 'two')),
    answered('r2', 'toolu_2', 'second'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_2' })
  const lines = [...ranLines('one'), ...gaveLines('first'), ...reportLines('a1', 'toolu_a'), ...reportLines('a1', 'toolu_b'), ...ranLines('two'), ...gaveLines('second')]

  expect(out.result).toBe(wholeReply(lines))
})

test('recall: a stretch that ends on a report waits for the calls still open, as one that ends on a result', async ($, on) => {
  const transcript = [
    replied('a1', 'm1', callBlock('toolu_1', 'one')),
    reported('n1', 'a1', 'toolu_a'),
    reported('n2', 'a2', 'toolu_b'),
    answered('r1', 'toolu_1', 'first'),
    replied('a2', 'm2', callBlock('toolu_2', 'two')),
    answered('r2', 'toolu_2', 'second'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..a1@toolu_a' })

  expect(out.result).toBe(wholeReply([...ranLines('one'), ...reportLines('a1', 'toolu_a'), ...gaveLines('first')]))
})

test('recall: a stretch that starts on a report leaves out the reply before it, written again or not', async ($, on) => {
  const earlier = (suffix: string) => [
    replied(`p1${suffix}`, 'm0', textBlock('Before the stretch.')),
    replied(`p2${suffix}`, 'm0', callBlock('toolu_0', 'zero')),
    answered(`p3${suffix}`, 'toolu_0', 'zero output'),
  ]
  const transcript = [
    ...earlier(''),
    reported('n1', 'a1', 'toolu_0'),
    boundary,
    ...earlier('-copy'),
    reported('n1-copy', 'a1', 'toolu_0'),
    replied('a1', 'm1', textBlock('It found it.')),
    replied('a2', 'm1', callBlock('toolu_1', 'one')),
    answered('r1', 'toolu_1', 'first'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'a1@toolu_0..toolu_1' })

  expect(out.result).toBe(wholeReply([...reportLines('a1', 'toolu_0'), '[assistant]', 'It found it.', ...ranLines('one'), ...gaveLines('first')]))
})

test('recall: a note of one report returns that report', async ($, on) => {
  serve(on, [reported('n1', 'a1', 'toolu_a'), replied('a1', 'm1', textBlock('Noted.')), reported('n2', 'a1', 'toolu_b')].join('\n'))
  const out = await recall($, { id: 'a1@toolu_b..a1@toolu_b' })

  expect(out.result).toBe(wholeReply(reportLines('a1', 'toolu_b')))
})

test('recall: a report that is not in the transcript is not found', async ($, on) => {
  serve(on, [ran('u1', 'toolu_1', { command: 'one' }), answered('u2', 'toolu_1', 'first'), reported('n1', 'a1', 'toolu_a')].join('\n'))

  expect((await recall($, { id: 'toolu_1..a1@toolu_x' })).deny).toContain('the work behind note toolu_1..a1@toolu_x')
  expect((await recall($, { id: 'a2@toolu_a..toolu_1' })).deny).toContain('the work behind note a2@toolu_a..toolu_1')
})

// A notification that arrives while the model works is an attachment row, not a user row.
const queued = (uuid: string, task: string, toolUse: string, commandMode = 'task-notification') =>
  JSON.stringify({ type: 'attachment', uuid, attachment: { type: 'queued_command', commandMode, prompt: notification(task, toolUse), origin: { kind: commandMode } } })

test('recall: a report that came mid-turn reads inside the stretch, once, and not from before it', async ($, on) => {
  const transcript = [
    queued('q0', 'a0', 'toolu_z'),
    replied('a1', 'm1', textBlock('Starting.')),
    replied('a2', 'm1', callBlock('toolu_1', 'one')),
    answered('r1', 'toolu_1', 'first'),
    queued('q2', 'a2', 'toolu_b'),
    replied('a3', 'm2', callBlock('toolu_2', 'two')),
    answered('r2', 'toolu_2', 'second'),
    boundary,
    // Later copies as user rows: the report from before the stretch and one inside it.
    reported('n0', 'a0', 'toolu_z'),
    reported('n2', 'a2', 'toolu_b'),
    replied('a4', 'm3', callBlock('toolu_3', 'three')),
    answered('r3', 'toolu_3', 'third'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_3' })
  const lines = ['[assistant]', 'Starting.', ...ranLines('one'), ...gaveLines('first'), ...reportLines('a2', 'toolu_b'), ...ranLines('two'), ...gaveLines('second'), ...ranLines('three'), ...gaveLines('third')]

  expect(out.result).toBe(wholeReply(lines))
})

test('recall: a report attached behind the last result belongs to the stretch, what follows the next row does not', async ($, on) => {
  const transcript = [
    replied('a1', 'm1', callBlock('toolu_1', 'one')),
    answered('r1', 'toolu_1', 'first'),
    queued('q1', 'a1', 'toolu_a'),
    reported('n1', 'a2', 'toolu_b'),
    queued('q2', 'a3', 'toolu_c'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_1' })

  expect(out.result).toBe(wholeReply([...ranLines('one'), ...gaveLines('first'), ...reportLines('a1', 'toolu_a')]))
})

test('recall: a report behind a meta row after the last result belongs to the stretch', async ($, on) => {
  const transcript = [
    replied('a1', 'm1', callBlock('toolu_1', 'one')),
    answered('r1', 'toolu_1', 'first'),
    entry('user', 'u1', 'the text of a skill', { isMeta: true }),
    queued('q1', 'a1', 'toolu_a'),
    entry('user', 'u2', 'stop'),
    queued('q2', 'a2', 'toolu_b'),
  ].join('\n')
  serve(on, transcript)
  const out = await recall($, { id: 'toolu_1..toolu_1' })

  expect(out.result).toBe(wholeReply([...ranLines('one'), ...gaveLines('first'), ...reportLines('a1', 'toolu_a')]))
})

test('recall: a queued message of the user is no task report', async ($, on) => {
  serve(on, [replied('a1', 'm1', callBlock('toolu_1', 'one')), answered('r1', 'toolu_1', 'first'), queued('q1', 'a1', 'toolu_a', 'prompt')].join('\n'))
  const out = await recall($, { id: 'toolu_1..toolu_1' })

  expect(out.result).toBe(wholeReply([...ranLines('one'), ...gaveLines('first')]))
})

test('recall: a task id that holds an at sign still ends a stretch', async ($, on) => {
  serve(on, [reported('n1', 'worker@team', 'toolu_a'), replied('a1', 'm1', callBlock('toolu_1', 'one')), answered('r1', 'toolu_1', 'first')].join('\n'))
  const out = await recall($, { id: 'worker@team@toolu_a..toolu_1' })

  expect(out.result).toBe(wholeReply([...reportLines('worker@team', 'toolu_a'), ...ranLines('one'), ...gaveLines('first')]))
})

test('session start: registers the recall and hide tools and the stats command', async ($, on) => {
  const stand = serve(on, TRANSCRIPT)
  const { specs, commands } = await startSession($, on)

  expect(specs.map(spec => spec.name)).toEqual(['recall', 'hide'])
  expect(specs[0].isDeferred).toBe(false)
  expect(specs[0].isReadOnly).toBe(true)
  expect(specs[0].inputSchema.required).toEqual(['id'])
  expect(Object.keys(specs[0].inputSchema.properties)).toEqual(['id', 'pattern', 'offset', 'limit', 'char_offset'])
  expect(specs[1].isDeferred).toBe(false)
  expect(specs[1].isReadOnly).toBeUndefined()
  expect(Object.keys(specs[1].inputSchema.properties)).toEqual(['keep'])
  expect(specs[1].description).toContain('until the session is idle')
  expect(commands.map(command => command.name)).toEqual(['ctx-stats'])
  expect(stand.logs).toEqual([])
})
