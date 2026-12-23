import type { EngineInterface, On } from 'claude-code'
import { recordEvent } from './ledger'
import { getProfile } from './profiles'

// The tool only records the request: compaction is rejected while a turn runs, so it starts when the session goes idle.
// The request is dropped when the conversation is swapped or ends, and when a compaction of the main thread ran meanwhile.
// The validator refuses a registering function whose value is kept, so the request is module state and
// compaction clears it through clearHideRequest.
let pendingKeeps: string[] | undefined
// The engine skips a personal mod's compaction hook on some accounts, and the own request is then a full summary.
// The hook marks that it ran; a request that resolved without the mark turns the hide tool off until the next session.
let hasHookRun = false
let isEditingRefused = false

export function clearHideRequest(): void {
  pendingKeeps = undefined
}

export function markCompactionHook(): void {
  hasHookRun = true
}

export function resetHideTool(): void {
  clearHideRequest()
  isEditingRefused = false
}

// Both profiles' tools are served; only the one the profile registered is ever called.
async function serveHide($: EngineInterface, e: { agentId?: string }): Promise<{ result: string } | { deny: string }> {
  const profile = getProfile()
  if (e.agentId !== undefined) return { deny: profile.subagentDeniedText }
  if (isEditingRefused) return { deny: profile.editingRefusedText }

  const keep = (e as Record<string, unknown>)[profile.keepField]
  const trimmed = typeof keep === 'string' ? keep.trim() : ''
  pendingKeeps = [...(pendingKeeps ?? []), ...(trimmed === '' ? [] : [trimmed])]
  await recordEvent($, { event: 'hide' })

  return { result: profile.queuedText }
}

// A rejected call and a skipped compaction say nothing about the hook: nothing was compacted.
async function runHideRequest($: EngineInterface): Promise<void> {
  if (pendingKeeps === undefined) return

  const keeps = pendingKeeps
  pendingKeeps = undefined
  hasHookRun = false
  let isSkipped: boolean
  try {
    isSkipped = (await $.session.compact({ instructions: keeps.length === 0 ? undefined : keeps.join('; ') })).skip !== undefined
  } catch (error) {
    $.ui.log(`the requested tidy-up did not run: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`)
    return
  }
  if (hasHookRun || isSkipped) return

  isEditingRefused = true
  pendingKeeps = undefined
  $.ui.log('this account does not let the mod edit the history; the hide tool is off for this session')
}

export function registerHide(on: On): void {
  on('tool.call', { tool: 'mcp__ctx__hide' }, ($, e) => serveHide($, e))
  on('tool.call', { tool: 'mcp__ctx__trim' }, ($, e) => serveHide($, e))

  on('session.state', async ($, e, next) => {
    const echoed = await next(e)
    if (e.status === 'idle') await runHideRequest($)

    return echoed
  }).catch(($, e, next) => next(e))

  on('session.load', ($, e, next) => {
    pendingKeeps = undefined

    return next(e)
  }).catch(($, e, next) => next(e))
}
