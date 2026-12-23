import type { EngineInterface, Register, SessionCompactInput, SessionMessage, UiLogOptions } from 'claude-code'
import { chooseProfile } from './account'
import { registerContextLine } from './context'
import { applyReply, type Edit, parseReply, PlanFailure } from './edit'
import { clearHideRequest, markCompactionHook, registerHide, resetHideTool } from './hide'
import { type CompactionOutcome, type CompactionTrigger, type ForkUsage, pruneLedger, recordEvent } from './ledger'
import { CHARS_PER_TOKEN } from './limits'
import { getProfile, type Profile, setProfile } from './profiles'
import { getPendingStart, readLastReplyCalls } from './pending'
import { registerRecall } from './recall'
import { registerStats, STATS_ARGUMENTS, STATS_DESCRIPTION } from './stats'
import { countChars, countKindChars, findLargeOutputs, type Output, splitUnits, type Unit } from './steps'
import { validateTranscriptForRecall } from './transcript'
import { accountCompaction, endAccountingSession, registerAccounting } from './usage'

// The edited history is the wanted result: core's summary only helps when it leaves no room to work.
const MAX_WINDOW_SHARE = 0.8

type Plan = Edit & { droppedCutCount: number; isTooLarge: boolean }
// What the ledger records of one compaction, filled in as the plan goes. `offered`: the units the model could act on.
type Trace = { offered: number; droppedCuts: number; proposedCuts?: number; contextTokens?: number; window?: number; fork?: ForkUsage; forkedAt?: number; forkMilliseconds?: number }

function buildPrompt(units: readonly Unit[], instructions?: string): string {
  const profile = getProfile()
  const rows = units.map((unit, index) => ({
    number: index + 1,
    kind: profile.kinds[unit.kind === 'step' && !unit.isClosed ? 'openStep' : unit.kind],
    size: unit.chars,
    label: unit.label,
  }))

  return profile.buildForkPrompt(rows, instructions)
}

// A note, a step that can be cut and has a call to recall by, or a step with a large output to hide.
function isActionable(unit: Unit, outputs: readonly Output[]): boolean {
  if (unit.kind === 'note') return true
  if (unit.kind !== 'step') return false

  return (unit.isClosed && unit.ids !== undefined) || outputs.some(output => unit.callIds.includes(output.id))
}

const estimateTokens = (messages: readonly SessionMessage[]): number => countChars(messages) / CHARS_PER_TOKEN

// The tokens the last response read count the system prompt, tools and images the estimate lacks.
async function isAboveWindowShare($: EngineInterface, messages: readonly SessionMessage[], pending: readonly SessionMessage[], edit: Edit, trace: Trace): Promise<boolean> {
  const context = (await $.session.usage({ breakdown: 'summary' })).context
  const { tokens, breakdown } = context
  // The compaction window may be smaller than the model's window; only the breakdown knows it.
  const compactionWindow = breakdown?.rawMaxTokens ?? context.window
  trace.contextTokens = tokens
  trace.window = compactionWindow > 0 ? compactionWindow : undefined
  if (!(compactionWindow > 0)) return true

  // `tokens` is the input of the last request: it lacks the last response's assistant rows and the results after them.
  const pendingTokens = tokens === undefined ? 0 : estimateTokens(pending)
  const currentTokens = tokens === undefined ? breakdown?.totalTokens : tokens + pendingTokens
  // By the share of characters kept: thinking takes tokens and has no characters, so characters / 4 understate the saving.
  const remainingTokens = currentTokens === undefined ? estimateTokens(edit.messages) : (currentTokens * countChars(edit.messages)) / countChars(messages)

  return remainingTokens > compactionWindow * MAX_WINDOW_SHARE
}

// The mod's own request only edits, so it needs no size check: core never summarizes it.
async function planEditing($: EngineInterface, e: SessionCompactInput, isOwnRequest: boolean, trace: Trace, logOptions?: UiLogOptions): Promise<Plan | undefined> {
  const profile = getProfile()
  // A stub and a note promise the recall tool, and only the transcript says where the last response began.
  let lastCalls: Set<string>
  try {
    lastCalls = await readLastReplyCalls($, await validateTranscriptForRecall($))
  } catch (error) {
    throw new PlanFailure('transcript', `condensed or hidden text could not be recalled: ${error instanceof Error ? error.message : String(error)}`)
  }
  // The fork replays the last API request, which holds no row from the pending start on,
  // so only what the model has already read is offered.
  const read = e.messages.slice(0, Math.max(getPendingStart(e.messages, lastCalls), 0))
  const units = splitUnits(read)
  const outputs = findLargeOutputs(read)
  trace.offered = units.filter(unit => isActionable(unit, outputs)).length
  if (trace.offered === 0) {
    $.ui.log(isOwnRequest ? 'nothing to condense' : 'nothing to condense, the ordinary compaction runs', logOptions)
    return undefined
  }

  const forkedAt = Date.now()
  const reply = await $.model.fork({ prompt: buildPrompt(units, e.instructions) })
  // Every reply but nothing-to-fork carries what the request cost, an unanswered one included.
  if ('usage' in reply) {
    trace.forkedAt = forkedAt
    trace.forkMilliseconds = Date.now() - forkedAt
    trace.fork = {
      input: reply.usage.input_tokens,
      cacheRead: reply.usage.cache_read_input_tokens,
      cacheWrite: reply.usage.cache_creation_input_tokens,
      output: reply.usage.output_tokens,
    }
  }
  if (!reply.isAnswered) throw new PlanFailure(`fork-${reply.reason}`, `the fork gave no answer (${reply.reason})`)

  const parsed = parseReply(reply.text, profile)
  trace.proposedCuts = parsed.cuts.length
  const { edit, droppedCutCount } = applyReply(e.messages, units, outputs, parsed, profile)
  trace.droppedCuts = droppedCutCount
  if (edit === undefined) {
    if (droppedCutCount > 0) throw new PlanFailure('no-valid-cut', `none of the ${droppedCutCount} proposed cuts could be applied`)
    $.ui.log('the model kept the whole history', logOptions)
    return undefined
  }

  // The state note and short notes can outweigh what they replace.
  if (edit.savedChars <= 0) {
    const message = 'the edit would not make the history shorter'
    // Any other compaction logs the failure where it hands the history to core.
    if (isOwnRequest) $.ui.log(message, logOptions)
    throw new PlanFailure('no-saving', message)
  }

  return { ...edit, droppedCutCount, isTooLarge: !isOwnRequest && (await isAboveWindowShare($, e.messages, e.messages.slice(read.length), edit, trace)) }
}

function describeEdit(plan: Plan): string {
  const applied = `cut ${plan.cutStepCount} steps into ${plan.cutCount} notes and hid ${plan.hiddenCount} tool outputs`

  return plan.droppedCutCount === 0 ? applied : `${applied}, dropped ${plan.droppedCutCount} cuts`
}

function describeStanding(plan: Plan): string {
  return `condensed the history, Claude's own summary was not used: ${describeEdit(plan)}, saved ${plan.savedChars} chars`
}

function toFailure(error: unknown): PlanFailure {
  if (error instanceof PlanFailure) return error

  return new PlanFailure('error', (error instanceof Error ? error.message : String(error)).slice(0, 200))
}

// A failed or kept-all plan changes nothing: the outcome says why. The own request that finds nothing to offer compacts
// nothing at all (`skip`); another compaction with nothing to offer goes to core unchanged (`no-candidates`).
function getEmptyOutcome(trace: Trace, failure: PlanFailure | undefined, isOwnRequest: boolean): CompactionOutcome {
  if (failure !== undefined) return `fallback:${failure.code}`
  if (trace.offered > 0) return 'kept-all'

  return isOwnRequest ? 'skip' : 'no-candidates'
}

// Both profiles' tools are named as literals: the engine reads the names from this file.
async function registerTools($: EngineInterface, profile: Profile): Promise<void> {
  if (profile.id === 'a') {
    try {
      await $.tool.register({ name: 'recall', description: profile.recallDescription, inputSchema: profile.recallInputSchema, isDeferred: false, isReadOnly: true })
    } catch {
      $.ui.log('the recall tool is not registered')
    }
    try {
      await $.tool.register({ name: 'hide', description: profile.hideDescription, inputSchema: profile.hideInputSchema, isDeferred: false })
    } catch {
      $.ui.log('the hide tool is not registered')
    }

    return
  }

  try {
    await $.tool.register({ name: 'read_saved', description: profile.recallDescription, inputSchema: profile.recallInputSchema, isDeferred: false, isReadOnly: true })
  } catch {
    $.ui.log('the read_saved tool is not registered')
  }
  try {
    await $.tool.register({ name: 'trim', description: profile.hideDescription, inputSchema: profile.hideInputSchema, isDeferred: false })
  } catch {
    $.ui.log('the trim tool is not registered')
  }
}

export const register: Register = on => {
  registerRecall(on)
  registerHide(on)
  registerContextLine(on)
  registerStats(on)
  registerAccounting(on)

  on('session.end', async ($, e, next) => {
    clearHideRequest()
    await endAccountingSession($)

    return next(e)
  }).catch(($, e, next) => next(e))

  // The only session.start hook (a second one without a matcher throws). The account picks the profile,
  // and the profile the tools: their names and texts differ per profile.
  on('session.start', async ($, e, next) => {
    resetHideTool()
    const profile = await chooseProfile($)
    setProfile(profile)
    await registerTools($, profile)
    try {
      await $.command.register({ name: 'ctx-stats', description: STATS_DESCRIPTION, argumentHint: STATS_ARGUMENTS })
    } catch {
      $.ui.log('the ctx-stats command is not registered')
    }
    await pruneLedger($)

    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)

    markCompactionHook()
    // A compaction that is not a precompute replaces the history the queued hide request was made over.
    if (e.trigger !== 'precompute') clearHideRequest()

    // Only the request this plugin makes (the hide tool's) is edit-only; another plugin's compaction takes the normal path.
    // `next.origin` is set by the host from the call's environment, so no other plugin can claim it.
    const isOwnRequest = e.trigger === 'plugin' && next.origin.plugin === $.plugin.name
    const trigger: CompactionTrigger = isOwnRequest ? 'own' : e.trigger

    // The engine hands the rows in `e.messages`; if a call carries none, the main conversation's rows stand in.
    // Core and `next` never get anything but a non-empty list.
    const messages = Array.isArray(e.messages) ? e.messages : await $.session.messages().catch(() => undefined)
    if (messages === undefined || messages.length === 0) {
      await recordEvent($, { event: 'compaction', transcriptPath: '', trigger, outcome: 'skip', isSummarized: false, offered: 0, hidden: 0, savedChars: 0, cuts: 0, cutSteps: 0, noteChars: 0, droppedCuts: 0 })

      return { skip: 'the compaction holds no messages' }
    }
    const input = { ...e, messages }

    // A precompute runs in the background; its lines go to the debug log only.
    const logOptions: UiLogOptions | undefined = e.trigger === 'precompute' ? { to: 'debug' } : undefined
    const trace: Trace = { offered: 0, droppedCuts: 0 }
    let plan: Plan | undefined
    let failure: PlanFailure | undefined
    try {
      plan = await planEditing($, input, isOwnRequest, trace, logOptions)
    } catch (error) {
      failure = toFailure(error)
    }

    // The ledger line is written once the outcome is known: after core has answered when the history goes to it.
    const record = async (outcome: CompactionOutcome, isSummarized = false) => {
      const applied = outcome === 'stands' || outcome === 'core' ? plan : undefined

      const counts = {
        trigger,
        outcome,
        isSummarized: isSummarized && trigger !== 'precompute',
        hidden: applied?.hiddenCount ?? 0,
        savedChars: applied?.savedChars ?? 0,
        cuts: applied?.cutCount ?? 0,
        cutSteps: applied?.cutStepCount ?? 0,
        fork: trace.fork,
      }
      // Before the ledger line: a session without totals starts from its ledger, which must not hold this one yet.
      const { at, sizeBefore, idleSeconds } = await accountCompaction($, counts, applied?.ids, trace.forkedAt)

      return recordEvent(
        $,
        {
          event: 'compaction',
          transcriptPath: await $.session.info().then(info => info.transcriptPath, () => ''),
          ...counts,
          offered: trace.offered,
          noteChars: applied?.noteChars ?? 0,
          droppedCuts: trace.droppedCuts,
          contextTokens: trace.contextTokens,
          window: trace.window,
          forkMilliseconds: trace.forkMilliseconds,
          proposedCuts: trace.proposedCuts,
          sizeBefore,
          idleSeconds,
          charsBefore: countKindChars(messages),
          charsAfter: applied === undefined ? undefined : countKindChars(applied.messages),
        },
        at,
      )
    }
    const passToCore = async (messages: SessionMessage[], outcome: CompactionOutcome) => {
      try {
        const result = await next({ ...input, messages })
        // Core may answer with a skip (a blocking PreCompact hook): nothing was compacted.
        if (result.skip !== undefined) await record('core-skip')
        else await record(outcome, true)

        return result
      } catch (error) {
        await record('fallback:core-error')
        throw error
      }
    }

    // The own request edits and never summarizes: no `next`, and a skip when nothing changed.
    if (isOwnRequest) {
      if (plan === undefined) {
        await record(getEmptyOutcome(trace, failure, true))

        return { skip: failure?.message ?? 'nothing was condensed or hidden' }
      }
      $.ui.log(describeStanding(plan), logOptions)
      await record('stands')

      return { messages: plan.messages }
    }

    // A resumed session has nothing to fork until its first request: a manual /compact waits for one instead of a full summary.
    if (e.trigger === 'manual' && failure?.code === 'fork-nothing-to-fork') {
      await record('skip')

      return { skip: 'Nothing was compacted: this session has sent no request yet. Send any message first, then run /compact again.' }
    }

    if (failure !== undefined) $.ui.log(`compaction left to the engine: ${failure.message}`, logOptions)
    if (plan === undefined) return passToCore(input.messages, getEmptyOutcome(trace, failure, false))

    // Still large: core summarizes the edited history. Otherwise the edited history stands.
    if (plan.isTooLarge) {
      const result = await passToCore(plan.messages, 'core')
      // The line says what core did with the edited history, so it comes after core has answered.
      $.ui.log(
        result.skip !== undefined
          ? `core skipped the compaction: ${result.skip}`
          : `${describeEdit(plan)} (${plan.savedChars} chars shorter), then core summarized the history`,
        logOptions,
      )

      return result
    }
    $.ui.log(describeStanding(plan), logOptions)
    await record('stands')

    return { messages: plan.messages }
  }).catch(($, e, next) => next(e))
}
