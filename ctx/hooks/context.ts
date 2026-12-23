import type { On, SessionContextUsage } from 'claude-code'
import { getProfile } from './profiles'

type Block = { type: string; content?: unknown; [field: string]: unknown }

function buildContextLine(context: SessionContextUsage): string | undefined {
  if (context.tokens === undefined || !(context.window > 0)) return undefined

  return getProfile().buildContextLine(context.tokens, context.window)
}

function addLine(block: Block, line: string): Block {
  if (typeof block.content === 'string') return { ...block, content: `${block.content}\n${line}` }
  if (!Array.isArray(block.content)) return block

  const parts = block.content as { type: string; text?: string }[]
  const lastTextIndex = parts.findLastIndex(part => part.type === 'text')
  if (lastTextIndex < 0) return block

  return { ...block, content: parts.map((part, index) => (index === lastTextIndex ? { ...part, text: `${part.text}\n${line}` } : part)) }
}

// The usage call is made without the breakdown: it runs on every tool result, so the model's window is the W.
export function registerContextLine(on: On): void {
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)

    const line = buildContextLine((await $.session.usage()).context)
    if (line === undefined) return next(e)

    const content = e.message.content.map(block => (block.type === 'tool_result' ? addLine(block, line) : block))
    // A rewrite has a cost: a row with nothing to add goes on as it is.
    if (content.every((block, index) => block === e.message.content[index])) return next(e)

    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => next(e))
}
