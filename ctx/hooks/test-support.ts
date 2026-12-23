import type { Profile } from './profiles'

// Shared by the tests: stands for the engine beneath the plugin (files, environment, session id) and a session start.
export const DATA_DIRECTORY = '/data'
export const LEDGER_DIRECTORY = `${DATA_DIRECTORY}/ledger`
export const LEDGER_PATH = `${LEDGER_DIRECTORY}/sess-1.jsonl`
export const ACCOUNT_DIRECTORY = '/accounts/one'
export const SESSION_ID = 'sess-1'

const READ_LIMIT_BYTES = 4 * 1024 * 1024
const WRITE_LIMIT_BYTES = 4 * 1024 * 1024

export type Engine = {
  files: Map<string, string>
  sizes: Map<string, number>
  mtimes: Map<string, number>
  env: Record<string, string | undefined>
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
export function engine(on: any, env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: ACCOUNT_DIRECTORY }): Engine {
  const encoder = new TextEncoder()
  const versions = new Map<string, number>()
  const state: Engine = {
    files: new Map(),
    sizes: new Map(),
    mtimes: new Map(),
    env,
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
  on('env.get', (_: unknown, e: { name: string }) => ({ value: state.env[e.name] }))
  on('process.hookEnv', () => ({ value: state.hookEnv }))
  on('session.id', () => ({ value: state.sessionId }))

  return state
}

export type Started = { specs: any[]; commands: any[] }

// Starts the session as the engine does: the plugin picks its profile and registers its tools and command. The kit loads the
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

// Every string a profile can put in front of the model, by name: texts, field names, schema keys and what its
// builders return for sample input. A new Profile member that is not listed here fails the check, so none escapes it.
export function collectProfileTexts(profile: Profile): Record<string, string> {
  const rows = [{ number: 1, kind: profile.kinds.step, size: 5000, label: 'Bash "cmd 1"' }]
  // Fields are named by position: the names themselves differ between profiles and are texts of their own.
  const schemaTexts = (name: string, schema: Record<string, unknown>) =>
    Object.entries(schema.properties as Record<string, { description: string }>).flatMap(([key, field], index) => [[`${name} field name ${index}`, key], [`${name} field ${index}`, field.description]])
  const { fields, errors } = profile
  const handlers: Record<keyof Profile, () => [string, string][]> = {
    id: () => [],
    fields: () => Object.entries(fields).map(([key, name]) => [`field ${key}`, name]),
    keepField: () => [['keepField', profile.keepField]],
    recallDescription: () => [['recallDescription', profile.recallDescription]],
    recallInputSchema: () => schemaTexts('recall', profile.recallInputSchema) as [string, string][],
    hideDescription: () => [['hideDescription', profile.hideDescription]],
    hideInputSchema: () => schemaTexts('hide', profile.hideInputSchema) as [string, string][],
    queuedText: () => [['queuedText', profile.queuedText]],
    subagentDeniedText: () => [['subagentDeniedText', profile.subagentDeniedText]],
    editingRefusedText: () => [['editingRefusedText', profile.editingRefusedText]],
    stubPrefix: () => [['stubPrefix', profile.stubPrefix]],
    buildStub: () => [['stub', profile.buildStub({ size: 5000, tool: 'Bash', head: 'cmd 1', id: 't1' })]],
    contextLinePattern: () => [['contextLinePattern', profile.contextLinePattern.source]],
    buildContextLine: () => [['contextLine', profile.buildContextLine(95_000, 200_000)]],
    kinds: () => Object.entries(profile.kinds).map(([key, name]) => [`kind ${key}`, name]),
    replyKeys: () => Object.entries(profile.replyKeys).map(([key, name]) => [`reply key ${key}`, name]),
    notePattern: () => [['notePattern', profile.notePattern.source]],
    buildNote: () => [['note', profile.buildNote({ id: 't1..t2', note: 'nope' })]],
    stateHeader: () => [['stateHeader', profile.stateHeader]],
    buildState: () => [['state', profile.buildState('nope')]],
    textLabel: () => [['textLabel', profile.textLabel]],
    buildCallLabel: () => [['callLabel', profile.buildCallLabel('Bash')]],
    buildResultLabel: () => [['resultLabel', profile.buildResultLabel('Bash', false)], ['errorLabel', profile.buildResultLabel('Bash', true)]],
    buildForkPrompt: () => [['forkPrompt', profile.buildForkPrompt(rows)], ['forkPromptGuidance', profile.buildForkPrompt(rows, 'the plan')]],
    rangeFooter: () => [['rangeFooter', profile.rangeFooter(1, 400, 1000, 401)], ['rangeEnd', profile.rangeFooter(1, 2, 2)]],
    partFooter: () => [['partFooter', profile.partFooter(1, 0, 20000, 30000)]],
    matchesFooter: () => [['matchesFooter', profile.matchesFooter(2, 9, 100, 1000, 251)], ['matchesAll', profile.matchesFooter(9, 9, 1, 1000)]],
    buildPartLabel: () => [['partLabel', profile.buildPartLabel(7, 20000)]],
    buildSpanLabel: () => [['spanLabel', profile.buildSpanLabel(7, 460, 759, 1506)]],
    errors: () => {
      const texts: Record<keyof typeof errors, () => string[]> = {
        idRequired: () => [errors.idRequired],
        patternType: () => [errors.patternType],
        wholeNumber: () => [errors.wholeNumber(fields.offset, 1)],
        partWithPattern: () => [errors.partWithPattern],
        offsetPastEnd: () => [errors.offsetPastEnd(5000, 1000)],
        partPastEnd: () => [errors.partPastEnd(6, 1, 5)],
        badPattern: () => [errors.badPattern],
        notFound: () => [errors.notFound('nope'), errors.notFound('nope', { scannedMiB: 512, totalMiB: 600 })],
        noteNotFound: () => [errors.noteNotFound('t1..t2'), errors.noteNotFound('t1..t2', { scannedMiB: 512, totalMiB: 600 })],
        noTranscript: () => [errors.noTranscript],
        failed: () => [errors.failed('boom')],
      }
      for (const key of Object.keys(errors)) {
        if (!(key in texts)) throw new Error(`Profile error ${key} is not covered by the text check`)
      }

      return (Object.keys(texts) as (keyof typeof errors)[]).flatMap(key => texts[key]().map((text, index): [string, string] => [`error ${key} ${index}`, text]))
    },
  }
  for (const key of Object.keys(profile)) {
    if (!(key in handlers)) throw new Error(`Profile member ${key} is not covered by the text check`)
  }

  return Object.fromEntries((Object.keys(handlers) as (keyof Profile)[]).flatMap(key => handlers[key]()))
}

const WORDS = /[A-Za-z0-9_]+/g
// The sample input is the same for both profiles, so it is no shared text.
const SAMPLE_WORDS = new Set(['bash', 'cmd', 't1', 'nope', 'boom'])
const COMMON_LONG_WORDS = new Set(['javascript', 'transcript'])
const FOUR_WORDS = 4

// The wording two profiles have in common: a run of four words, an identifier with an underscore or a long word.
// Returns the shared pieces, empty when the wording differs.
export function findSharedText(first: Profile, second: Profile): string[] {
  const textsOfFirst = Object.entries(collectProfileTexts(first))
  const textsOfSecond = Object.entries(collectProfileTexts(second))
  const wordsOf = (text: string) => (text.toLowerCase().match(WORDS) ?? []).filter(word => !/^\d+k?$/.test(word) && !SAMPLE_WORDS.has(word))
  const grams = (text: string) => {
    const words = wordsOf(text)

    return words.slice(0, Math.max(0, words.length - FOUR_WORDS + 1)).map((_word, index) => words.slice(index, index + FOUR_WORDS).join(' '))
  }
  const isDistinctive = (word: string) => (word.includes('_') || word.length >= 9) && !COMMON_LONG_WORDS.has(word)
  const gramsOfFirst = new Set(textsOfFirst.flatMap(([, text]) => grams(text)))
  const distinctiveOfFirst = new Set(textsOfFirst.flatMap(([, text]) => wordsOf(text).filter(isDistinctive)))
  const shared = new Set<string>()

  for (const [name, text] of textsOfSecond) {
    for (const gram of grams(text)) if (gramsOfFirst.has(gram)) shared.add(`${name}: "${gram}"`)
    for (const word of wordsOf(text)) if (distinctiveOfFirst.has(word)) shared.add(`${name}: ${word}`)
  }

  return [...shared]
}
