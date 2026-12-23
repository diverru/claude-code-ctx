import { expect, test } from 'claude-code/testing'
import { markCompactionHook, registerHide } from './hide'
import { register } from './register'

const ACCOUNT_DIRECTORY = '/accounts/one'

// The kit cannot make the engine skip a plugin's hook, so the hooks of the hide tool run over a stand-in of `on` and
// `$`. The stand-in keeps no ledger: the line of a queued request fails into the debug log.
function stand(registrar: (on: any, options: any) => void, compact: () => Promise<unknown>, profile: 'a' | 'b' = 'a') {
  const handlers = new Map<string, any>()
  registrar(
    ((event: string, matcherOrHandler: any, matched?: unknown) => {
      handlers.set(matched === undefined ? event : `${event} ${matcherOrHandler.tool ?? matcherOrHandler.door}`, matched ?? matcherOrHandler)

      return { catch: () => undefined }
    }) as any,
    {},
  )
  const logs: string[] = []
  const seen = { compactions: 0, logs }
  const $ = {
    ui: {
      log: (text: string, options?: { to?: string }) => {
        if (options?.to !== 'debug') logs.push(text)
      },
    },
    session: {
      compact: () => {
        seen.compactions++

        return compact()
      },
    },
    env: { get: async (name: string) => (name === 'CLAUDE_CONFIG_DIR' ? ACCOUNT_DIRECTORY : undefined) },
    process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/data' }) },
    fs: { read: async () => JSON.stringify({ [ACCOUNT_DIRECTORY]: profile }), list: async () => [] },
    tool: { register: async () => ({}) },
    command: { register: async () => ({}) },
  }
  const echo = async (e: unknown) => e
  const call = (tool: 'hide' | 'trim') => handlers.get(`tool.call mcp__ctx__${tool}`)($, {})
  const idle = () => handlers.get('session.state')($, { status: 'idle' }, echo)
  const start = () => handlers.get('session.start')($, { cwd: '/' }, echo)

  return { seen, call, idle, start }
}

const QUEUED = { result: 'Queued: the tidy-up runs when the session is idle.' }
const REFUSED = { deny: 'hide is off for this session: this account does not let the mod edit the history' }
const REFUSED_LINE = 'this account does not let the mod edit the history; the hide tool is off for this session'
const resolved = async () => ({ messages: [] })
const hooked = async () => {
  markCompactionHook()

  return { messages: [] }
}

// The first test of this file turns the tool off; every later one starts a session to turn it on again.
test('hide: a compaction that resolved without the hook turns the tool off for the session', async () => {
  const { seen, call, idle } = stand(registerHide, resolved)

  expect(await call('hide')).toEqual(QUEUED)
  await idle()
  expect(seen.logs).toEqual([REFUSED_LINE])

  expect(await call('hide')).toEqual(REFUSED)
  await idle()
  expect(seen.compactions).toBe(1)
  expect(seen.logs).toEqual([REFUSED_LINE])
})

test('hide: a new session start turns the tool on again', async () => {
  const { call, start } = stand(register, resolved)
  expect(await call('hide')).toEqual(REFUSED)

  await start()

  expect(await call('hide')).toEqual(QUEUED)
})

test('hide: a compaction that ran the hook leaves the tool on', async () => {
  const { seen, call, idle, start } = stand(register, hooked)
  await start()

  await call('hide')
  await idle()

  expect(await call('hide')).toEqual(QUEUED)
  expect(seen.logs).toEqual([])
})

test('hide: a rejected compaction says nothing about the hook', async () => {
  const { seen, call, idle, start } = stand(register, async () => {
    throw new Error('a turn is running')
  })
  await start()

  await call('hide')
  await idle()

  expect(await call('hide')).toEqual(QUEUED)
  expect(seen.logs).toEqual(['the requested tidy-up did not run: a turn is running'])
})

test('hide: a skipped compaction says nothing about the hook', async () => {
  const { seen, call, idle, start } = stand(register, async () => ({ skip: 'blocked by a hook' }))
  await start()

  await call('hide')
  await idle()

  expect(await call('hide')).toEqual(QUEUED)
  expect(seen.logs).toEqual([])
})

test('hide: an earlier run of the hook does not count for a later request', async () => {
  const { seen, call, idle, start } = stand(register, resolved)
  await start()
  markCompactionHook()

  await call('hide')
  await idle()

  expect(seen.logs).toEqual([REFUSED_LINE])
})

// The profile is set at session start and stays for the rest of the file: this test goes last.
test('hide: profile b refuses in its own words', async () => {
  const { call, idle, start } = stand(register, resolved, 'b')
  await start()

  expect(await call('trim')).toEqual({ result: 'Scheduled; folding begins as soon as the session goes idle.' })
  await idle()

  expect(await call('trim')).toEqual({ deny: 'trim stays disabled until a new session starts, because the current login forbids this plugin to rewrite past turns.' })
})
