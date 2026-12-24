// Shared by the tests: stands for the engine beneath the plugin (files, session id) and a session start.
export const DATA_DIRECTORY = '/data'
export const LEDGER_DIRECTORY = `${DATA_DIRECTORY}/ledger`
export const LEDGER_PATH = `${LEDGER_DIRECTORY}/sess-1.jsonl`
export const SESSION_ID = 'sess-1'

const READ_LIMIT_BYTES = 4 * 1024 * 1024
const WRITE_LIMIT_BYTES = 4 * 1024 * 1024

export type Engine = {
  files: Map<string, string>
  sizes: Map<string, number>
  mtimes: Map<string, number>
  hookEnv: Record<string, string>
  failWrites: boolean
  failRemoves: boolean
  // What `session.id` answers; a test that needs its own session changes it before the first request.
  sessionId: string
  // What the plugin logged, in order.
  logs: { text: string; to?: string }[]
  // Files that stat and list but fail to read, as one removed in between does.
  unreadable: Set<string>
  reads: string[]
  // Called once a listing is built, before its answer returns: a place for a change that lands in between.
  afterList?: () => void
  // Called once a stat is answered, before it returns.
  afterStat?: (path: string) => void
  // Stat answers without a version, as an engine whose hooks omit it would.
  hideVersions?: boolean
  // Stores a file; its modification time is now unless given.
  put: (path: string, text: string, mtimeMs?: number) => void
  ledger: () => any[]
}

// A file system in memory beneath the plugin: stat, text and byte-range reads (at most 4 MiB, as the engine gives),
// whole-file writes, list, exists and remove. Sizes are UTF-8 bytes; modification times can be set per file.
export function engine(on: any): Engine {
  const encoder = new TextEncoder()
  const versions = new Map<string, number>()
  const state: Engine = {
    files: new Map(),
    sizes: new Map(),
    mtimes: new Map(),
    hookEnv: { CLAUDE_PLUGIN_DATA: DATA_DIRECTORY },
    failWrites: false,
    failRemoves: false,
    sessionId: SESSION_ID,
    logs: [],
    unreadable: new Set(),
    reads: [],
    put: (path, text, mtimeMs) => {
      state.files.set(path, text)
      versions.set(path, (versions.get(path) ?? 0) + 1)
      if (mtimeMs !== undefined) state.mtimes.set(path, mtimeMs)
      else state.mtimes.delete(path)
    },
    ledger: () =>
      (state.files.get(LEDGER_PATH) ?? '')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line)),
  }
  const bytesOf = (path: string): Uint8Array => {
    const text = state.files.get(path)
    if (text === undefined) throw new Error(`ENOENT: ${path}`)

    return encoder.encode(text)
  }
  const modifiedAt = (path: string): number => state.mtimes.get(path) ?? Date.now()

  on('fs.stat', (_: unknown, e: { path: string }) => {
    const answer = { kind: 'file', size: state.sizes.get(e.path) ?? bytesOf(e.path).length, mtimeMs: modifiedAt(e.path), isLink: false, version: state.hideVersions ? undefined : versions.get(e.path) }
    state.afterStat?.(e.path)

    return { value: answer }
  })
  on('fs.read', (_: unknown, e: { path: string; as?: string; offset?: number; length?: number }) => {
    const bytes = bytesOf(e.path)
    state.reads.push(e.path)
    if (state.unreadable.has(e.path)) throw new Error(`ENOENT: ${e.path}`)
    const start = e.offset ?? 0
    const part = bytes.subarray(start, start + (e.length ?? bytes.length))
    if (part.length > READ_LIMIT_BYTES || (e.length ?? 0) > READ_LIMIT_BYTES) throw new Error('the answer would be over 4 MiB')

    return { value: e.as === 'bytes' ? { base64: part.toBase64() } : new TextDecoder().decode(part) }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    if (state.failWrites) throw new Error('EACCES: disk is read-only')
    if (encoder.encode(e.text).length > WRITE_LIMIT_BYTES) throw new Error('the write is over 4 MiB')
    state.put(e.path, e.text)

    return { value: undefined }
  })
  on('fs.list', (_: unknown, e: { path: string }) => {
    const entries = [...state.files.keys()]
      .filter(path => path.startsWith(`${e.path}/`) && !path.slice(e.path.length + 1).includes('/'))
      .map(path => ({ name: path.slice(e.path.length + 1), kind: 'file', size: bytesOf(path).length, mtimeMs: modifiedAt(path), isLink: false }))
    state.afterList?.()

    return { value: entries }
  })
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: state.files.has(e.path) }))
  on('fs.remove', (_: unknown, e: { path: string; ifVersion?: number }) => {
    if (state.failRemoves) throw new Error('EBUSY')
    bytesOf(e.path)
    const version = versions.get(e.path) ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isDeleted: false, version } }
    state.files.delete(e.path)
    versions.delete(e.path)

    return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } }
  })
  on('ui.log', (_: unknown, e: { text: string; to?: string }) => {
    state.logs.push({ text: e.text, to: e.to })

    return { value: undefined }
  })
  on('process.hookEnv', () => ({ value: state.hookEnv }))
  on('session.id', () => ({ value: state.sessionId }))

  return state
}

export type Started = { specs: any[]; commands: any[] }

// Starts the session as the engine does: the plugin registers its tools and command. The kit loads the
// plugins at the first call on `$`, so every other stand-in of a test (`engine`, `usage`, ...) is registered before this.
// A stand-in's answer is plain data: no functions.
export async function startSession($: any, on: any): Promise<Started> {
  const started: Started = { specs: [], commands: [] }
  on('tool.register', (_: unknown, e: any) => {
    started.specs.push(e)

    return { value: { tool: e.name } }
  })
  on('command.register', (_: unknown, e: any) => {
    started.commands.push(e)

    return { value: { command: e.name } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  return started
}
