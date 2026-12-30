import { expect, test } from 'claude-code/testing'
import { DATA_DIRECTORY, engine, LEDGER_DIRECTORY, startSession } from './test-support'
import { getDayKey } from './totals'

const OPUS = 'claude-opus-5-5'
const SONNET = 'claude-sonnet-5-6'

type Counts = { read: number; write: number; input?: number; output?: number; model?: string; write5m?: number; write1h?: number }

const usageOf = ({ read, write, input = 10, output = 20, model = OPUS, write5m, write1h }: Counts) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  ephemeral_5m_input_tokens: write5m,
  ephemeral_1h_input_tokens: write1h,
  model,
})

// Stands for the engine beneath the plugin: one request per step, with the prompt cache the engine would report after it.
// As in the engine, `lastMissCauses` stays what the latest miss it saw left, until a step names a new one.
function stand(on: any, sessionId: string) {
  const files = engine(on)
  files.sessionId = sessionId
  const seen = { files, usage: null as object | null, causes: undefined as string[] | undefined, ttl: '1h' }
  on('turn.step', async function* (_: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: seen.usage }
  })
  on('turn.complete', () => ({ text: 'answer' }))
  on('session.usage', () => ({ value: { context: { window: 200_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: seen.ttl, lastMissCauses: seen.causes } } }))
  on('session.end', () => ({ sessionId }))

  return seen
}

async function begin($: any, on: any, sessionId: string) {
  const seen = stand(on, sessionId)
  await startSession($, on)
  seen.files.logs.length = 0
  const step = async (counts: Counts, causes?: string[], agentId?: string) => {
    seen.usage = usageOf(counts)
    seen.causes = causes ?? seen.causes
    const stream = $.turn.step({ turnId: 't', index: 0, model: OPUS, messageCount: 1, agentId })
    // The kit's stream has no `result`; the return value of the generator is what the hooks answered.
    let item = await stream.next()
    while (item.done !== true) item = await stream.next()

    return item.value
  }
  const complete = (agentId?: string) => $.turn.complete({ turnId: 't', answer: 'answer', durationMs: 1, isAborted: false, reason: 'answer', agentId })
  const totalsPath = `${DATA_DIRECTORY}/totals/${sessionId}.json`
  const totals = () => JSON.parse(seen.files.files.get(totalsPath)!)
  const today = () => totals().days[getDayKey(Date.now())]
  const misses = () =>
    (seen.files.files.get(`${LEDGER_DIRECTORY}/${sessionId}.jsonl`) ?? '')
      .split('\n')
      .filter(line => line.includes('"cache-miss"'))
      .map(line => JSON.parse(line))

  return { seen, step, complete, totalsPath, totals, today, misses }
}

test('usage: a turn writes its sums per model once, at its end, and leaves subagents out', async ($, on) => {
  const { seen, step, complete, totalsPath, today, misses } = await begin($, on, 'sums')

  await step({ read: 0, write: 40_000, write1h: 40_000, write5m: 0 })
  await step({ read: 40_000, write: 1_000, write1h: 0, write5m: 1_000 })
  await step({ read: 500, write: 6_000, model: SONNET })
  await step({ read: 7_000, write: 7_000 }, undefined, 'agent-1')
  expect(seen.files.files.has(totalsPath)).toBe(false)

  await complete('agent-1')
  expect(seen.files.files.has(totalsPath)).toBe(false)
  expect((await complete()).text).toBe('answer')

  expect(today().models).toEqual({
    [OPUS]: { requests: 2, input: 20, cacheRead: 40_000, write5m: 1_000, write1h: 40_000, output: 40 },
    // A write that named no lifetime has the cache's.
    [SONNET]: { requests: 1, input: 10, cacheRead: 500, write5m: 0, write1h: 6_000, output: 20 },
  })
  // The ledger gets no line per turn: only the change of model, which read far less, is there.
  expect(misses()).toHaveLength(1)
  expect(seen.files.files.get(`${LEDGER_DIRECTORY}/sums.jsonl`)!.trim().split('\n')).toHaveLength(1)
})

test('usage: a miss takes the engine causes only while they are news', async ($, on) => {
  const { step, complete, today, misses } = await begin($, on, 'miss')

  await step({ read: 90_000, write: 10_000 })
  // The engine counts a miss this mod does not: 70% of the previous request is still read.
  await step({ read: 70_000, write: 30_000 }, ['tools_changed'])
  await step({ read: 10_000, write: 95_000 }, ['system_prompt_changed', 'tools_changed'])
  // No new miss for the engine: the field still holds the causes of the one before.
  await step({ read: 0, write: 106_000 })
  expect(misses()).toEqual([])
  await complete()

  const lines = misses()
  expect(lines).toHaveLength(2)
  expect(lines[0]).toMatchObject({ causes: ['system_prompt_changed', 'tools_changed'], cacheRead: 10_000, cacheWrite: 95_000, previousTokens: 100_000, model: OPUS, idleSeconds: 0 })
  expect(lines[1]).toMatchObject({ causes: ['unknown'], previousTokens: 105_000 })
  expect(today().misses).toEqual([
    // Written again: what the previous request had cached and this one did not read.
    { cause: 'system_prompt_changed+tools_changed', model: OPUS, count: 1, write5m: 0, write1h: 90_000 },
    { cause: 'unknown', model: OPUS, count: 1, write5m: 0, write1h: 105_000 },
  ])
})

test('usage: what the mod sees comes before what the engine says', async ($, on) => {
  const { step, complete, misses } = await begin($, on, 'seen')

  await step({ read: 90_000, write: 10_000 })
  await step({ read: 0, write: 100_000, model: SONNET }, ['tools_changed'])
  // A lifetime the time passed since the previous request does not confirm.
  await step({ read: 0, write: 100_000, model: SONNET }, ['ttl_expired_1h', 'effort_changed'])
  await step({ read: 0, write: 100_000, model: SONNET }, ['ttl_expired_5m'])
  await complete()

  expect(misses().map(line => line.causes)).toEqual([['model_changed'], ['effort_changed'], ['unknown']])
})

test('usage: a small previous request cannot miss', async ($, on) => {
  const { step, complete, misses } = await begin($, on, 'small')

  await step({ read: 20_000, write: 10_000 })
  await step({ read: 0, write: 31_000 }, ['ttl_expired_1h'])
  await complete()

  expect(misses()).toEqual([])
})

test('usage: a session without a previous request counts no miss, whatever the engine still holds', async ($, on) => {
  const { seen, step, complete, misses, totals } = await begin($, on, 'fresh')

  await step({ read: 0, write: 50_000 }, ['ttl_expired_1h'])
  await complete()
  expect(misses()).toEqual([])
  expect(totals().last).toMatchObject({ tokens: 50_000, model: OPUS, ttl: '1h', causes: ['ttl_expired_1h'] })

  await $.session.end({ reason: 'clear', sessionId: 'fresh', resume: { id: 'fresh' } })
  seen.files.sessionId = 'cleared'
  await step({ read: 0, write: 50_000 })
  await complete()

  expect(seen.files.files.has(`${LEDGER_DIRECTORY}/cleared.jsonl`)).toBe(false)
})

test('usage: a resumed session is judged from the request its totals kept', async ($, on) => {
  const { seen, step, complete, totalsPath, misses } = await begin($, on, 'resumed')
  const last = { tokens: 200_000, at: Date.now() - 2 * 60 * 60 * 1000, model: OPUS, ttl: '1h', causes: [] }
  seen.files.put(totalsPath, JSON.stringify({ sessionId: 'resumed', days: {}, compactions: [], last }))

  // The engine starts a resumed session with no record, so it names no cause.
  await step({ read: 0, write: 201_000 })
  await complete()

  expect(misses()).toHaveLength(1)
  expect(misses()[0]).toMatchObject({ causes: ['ttl_expired_1h'], previousTokens: 200_000 })
  expect(misses()[0].idleSeconds).toBeGreaterThanOrEqual(7200)
})

test('usage: a shortened history or a warm resume is no break', async ($, on) => {
  const { seen, step, complete, totalsPath, misses } = await begin($, on, 'rewound')
  const last = { tokens: 160_000, at: Date.now() - 60_000, model: OPUS, ttl: '1h', causes: [] }
  seen.files.put(totalsPath, JSON.stringify({ sessionId: 'rewound', days: {}, compactions: [], last }))

  await step({ read: 160_000, write: 0 })
  // /rewind: under 70% of the previous request is read, and all but 500 of what is sent.
  await step({ read: 100_000, write: 500 }, ['messages_rewritten'])
  await complete()

  expect(misses()).toEqual([])
})

test('usage: the end of the session writes a turn cut short', async ($, on) => {
  const { step, today, misses } = await begin($, on, 'cut-short')

  await step({ read: 90_000, write: 10_000 })
  await step({ read: 0, write: 100_000 }, ['ttl_expired_5m'])
  await $.session.end({ reason: 'other', sessionId: 'cut-short', resume: { id: 'cut-short' } })

  expect(today().models[OPUS].requests).toBe(2)
  expect(misses()).toHaveLength(1)
})

test('usage: a session without totals starts from its ledger, whose compactions have no gain', async ($, on) => {
  const { seen, step, complete, totals } = await begin($, on, 'old')
  const line = { event: 'compaction', timestamp: new Date().toISOString(), sessionId: 'old', transcriptPath: '/t/old.jsonl', trigger: 'auto', outcome: 'stands', isSummarized: false, offered: 1, hidden: 1, savedChars: 4000, cutSteps: 2, cutReports: 1 }
  seen.files.put(`${LEDGER_DIRECTORY}/old.jsonl`, `${JSON.stringify(line)}\n`)

  await step({ read: 0, write: 10 })
  await complete()

  expect(totals().compactions).toHaveLength(1)
  expect(totals().compactions[0]).toMatchObject({ isStanding: true, isClosed: true, savedChars: 4000, cutSteps: 2, cutReports: 1 })
  expect(seen.files.reads).not.toContain('/t/old.jsonl')
})

test('usage: a failure of the accounting is one debug line and the turn goes on', async ($, on) => {
  const { seen, step, complete, totalsPath } = await begin($, on, 'broken')
  seen.files.put(totalsPath, '{broken')

  const result = await step({ read: 0, write: 10 })
  const done = await complete()

  expect(result.stopReason).toBe('end_turn')
  expect(done.text).toBe('answer')
  expect(seen.files.files.get(totalsPath)).toBe('{broken')
  expect(seen.files.logs).toHaveLength(1)
  expect(seen.files.logs[0]!.to).toBe('debug')
})
