import { expect, test } from 'claude-code/testing'
import { ACCOUNT_DIRECTORY, DATA_DIRECTORY, engine, startSession } from './test-support'

const LINE = '[context: 95k of 200k tokens]'

const append = ($: any, content: unknown, extra: Record<string, unknown> = {}) =>
  $.session.append({
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Bash' },
    uuid: 'row-1',
    message: { type: 'user', role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
    ...extra,
  })

const usage = (on: any, context: Record<string, unknown>) => on('session.usage', () => ({ value: { context, rateLimits: [] } }))

test('context line: a text result gets the line on its own row', async ($, on) => {
  usage(on, { window: 200_000, tokens: 95_000 })
  const out = await append($, 'output')

  expect(out.message.content[0].content).toBe(`output\n${LINE}`)
})

test('context line: a result of blocks gets it on its last text block, images stay', async ($, on) => {
  usage(on, { window: 200_000, tokens: 95_000 })
  const image = { type: 'image', source: { type: 'base64', data: 'AAAA' } }
  const out = await append($, [{ type: 'text', text: 'one' }, image, { type: 'text', text: 'two' }])

  expect(out.message.content[0].content).toEqual([{ type: 'text', text: 'one' }, image, { type: 'text', text: `two\n${LINE}` }])
})

test('context line: skipped when the tokens are unknown', async ($, on) => {
  usage(on, { window: 200_000 })
  const out = await append($, 'output')

  expect(out.message.content[0].content).toBe('output')
})

test('context line: skipped when the window is unknown', async ($, on) => {
  usage(on, { window: 0, tokens: 95_000 })
  const out = await append($, 'output')

  expect(out.message.content[0].content).toBe('output')
})

test('context line: a subagent row is left alone', async ($, on) => {
  usage(on, { window: 200_000, tokens: 95_000 })
  const out = await append($, 'output', { agentId: 'a1' })

  expect(out.message.content[0].content).toBe('output')
})

test('context line: only the tool-result door is touched', async ($, on) => {
  usage(on, { window: 200_000, tokens: 95_000 })
  const out = await append($, 'output', { door: 'prompt' })

  expect(out.message.content[0].content).toBe('output')
})

test('context line: a result of images only is left as it is', async ($, on) => {
  usage(on, { window: 200_000, tokens: 95_000 })
  const image = { type: 'image', source: { type: 'base64', data: 'AAAA' } }
  const out = await append($, [image])

  expect(out.message.content[0].content).toEqual([image])
})

// The profile is set at session start and stays for the rest of the file: this test goes last.
test('context line: an account on profile b gets the b format', async ($, on) => {
  engine(on).put(`${DATA_DIRECTORY}/accounts.json`, JSON.stringify({ [ACCOUNT_DIRECTORY]: 'b' }))
  usage(on, { window: 200_000, tokens: 95_000 })
  await startSession($, on)
  const out = await append($, 'output')

  expect(out.message.content[0].content).toBe('output\n[ctx 95k/200k]')
})
