import type { ForkUsage } from './ledger'
import type { CompactionTotals, HistoryTokens, ModelTotals, Ttl, WriteTokens } from './totals'

// US cents per million tokens: whole tokens times whole cents keeps the sums exact.
type Price = { input: number; cacheRead: number; write5m: number; write1h: number; output: number }

const OPUS_5_5: Price = { input: 400, cacheRead: 20, write5m: 500, write1h: 800, output: 2000 }
const SONNET_5_5: Price = { input: 200, cacheRead: 10, write5m: 250, write1h: 400, output: 1000 }
const OPUS_5: Price = { input: 500, cacheRead: 50, write5m: 625, write1h: 1000, output: 2500 }

const PRICES: Record<string, Price> = {
  'opus-5-6': OPUS_5_5,
  'opus-5-5': OPUS_5_5,
  'sonnet-5-6': SONNET_5_5,
  'sonnet-5-5': SONNET_5_5,
  'fable-5-2': { input: 800, cacheRead: 20, write5m: 1000, write1h: 1600, output: 4000 },
  'fable-5-1': { input: 1000, cacheRead: 25, write5m: 1250, write1h: 2000, output: 5000 },
  'opus-5': OPUS_5,
  'opus-4-8': OPUS_5,
  'opus-4-7': OPUS_5,
  'opus-4-6': OPUS_5,
}

// Claude Code's own compaction, as measured on 30 days of one user's sessions (297 of 301 automatic, medians): the
// summary call adds these to its read of the history, and the first request after it reads and writes these.
// docs/compaction.md, "Claude's own compaction, measured".
const CLAUDE_SUMMARY = { input: 3000, output: 4500 }
const CLAUDE_FIRST = { read: 25_000, write: 70_000 }
export const CLAUDE_HISTORY_TOKENS = CLAUDE_FIRST.read + CLAUDE_FIRST.write

// Family, major and, when the id has one, minor: an eight-digit date after them is not a minor.
const MODEL_PATTERN = /claude-([a-z]+-\d(?:-\d{1,2}(?!\d))?)/
const UNITS_PER_DOLLAR = 100 * 1_000_000

// A model that is not in the table has no price: what it did stays out of the dollars.
export function getPrice(model: string): Price | undefined {
  const name = MODEL_PATTERN.exec(model)?.[1]

  return name === undefined ? undefined : PRICES[name]
}

const getWriteRate = (price: Price, ttl: Ttl): number => (ttl === '1h' ? price.write1h : price.write5m)

export function getRequestsCost(model: string, sums: ModelTotals): number | undefined {
  const price = getPrice(model)
  if (price === undefined) return undefined

  const units = sums.input * price.input + sums.cacheRead * price.cacheRead + sums.write5m * price.write5m + sums.write1h * price.write1h + sums.output * price.output

  return units / UNITS_PER_DOLLAR
}

// What writing tokens again cost over reading them.
const getRewriteUnits = (price: Price, writes: WriteTokens): number => writes.write5m * (price.write5m - price.cacheRead) + writes.write1h * (price.write1h - price.cacheRead)

export function getRewriteCost(model: string, writes: WriteTokens): number | undefined {
  const price = getPrice(model)

  return price === undefined ? undefined : getRewriteUnits(price, writes) / UNITS_PER_DOLLAR
}

const getHistoryUnits = (price: Price, tokens: HistoryTokens): number => tokens.read * price.cacheRead + tokens.write5m * price.write5m + tokens.write1h * price.write1h

const getForkUnits = (price: Price, fork: ForkUsage, ttl: Ttl): number =>
  fork.input * price.input + fork.cacheRead * price.cacheRead + fork.cacheWrite * getWriteRate(price, ttl) + fork.output * price.output

// A history of this size for a request that found the cache cold. The system prefix survives, so what it still read is
// read, the rest written. A read over the prefix came from a cache only the fork kept warm, which the other two lack.
function getColdUnits(price: Price, size: number, read: number, ttl: Ttl): number {
  const kept = Math.min(read, CLAUDE_FIRST.read, size)

  return kept * price.cacheRead + (size - kept) * getWriteRate(price, ttl)
}

// What a fork that installed nothing cost. A row of an earlier version (no `later`) carries no dollars.
export function getForkCost({ fork, forkModel, forkTtl, later }: CompactionTotals): number | undefined {
  const price = getPrice(forkModel ?? '')
  if (later === undefined || fork === undefined || forkTtl === undefined || price === undefined) return undefined

  return getForkUnits(price, fork, forkTtl) / UNITS_PER_DOLLAR
}

// Dollars for the same requests after one compaction: as it was, with Claude's own compaction, with none. What the
// history grew by is the same in all three and is in none of them.
export type Costs = { mod: number; claude: number; none: number }
// `costs` are absent when what they need was not recorded, or a model has no price.
type CompactionValue = { costs?: Costs; isUnpriced?: true }

export function evaluateCompaction(row: CompactionTotals): CompactionValue {
  const { fork, forkModel, forkTtl, sizeBefore, first, later } = row
  if (!row.isStanding || fork === undefined || forkModel === undefined || forkTtl === undefined || sizeBefore === undefined || later === undefined) return {}
  const forkPrice = getPrice(forkModel)
  if (forkPrice === undefined) return { isUnpriced: true }

  const summaryRead = row.isLate ? getColdUnits(forkPrice, sizeBefore, row.forkRead ?? 0, forkTtl) : sizeBefore * forkPrice.cacheRead
  const units: Costs = {
    mod: getForkUnits(forkPrice, fork, forkTtl),
    claude: summaryRead + CLAUDE_SUMMARY.input * forkPrice.input + CLAUDE_SUMMARY.output * forkPrice.output,
    none: 0,
  }
  if (first !== undefined) {
    const price = getPrice(first.model)
    if (price === undefined) return { isUnpriced: true }
    units.mod += getHistoryUnits(price, first)
    units.claude += CLAUDE_FIRST.read * price.cacheRead + CLAUDE_FIRST.write * getWriteRate(price, first.ttl)
    units.none += first.isCold ? getColdUnits(price, sizeBefore, first.read, first.ttl) : sizeBefore * price.cacheRead
  }
  // A later request of a model without a price is left out of all three.
  for (const [model, sums] of Object.entries(later)) {
    const price = getPrice(model)
    if (price === undefined) continue
    // A history of this size over all these requests.
    const getUnits = (size: number) =>
      sums.cold.reduce((total, [read, ttl]) => total + getColdUnits(price, size, read, ttl), (sums.requests - sums.cold.length) * size * price.cacheRead)
    units.mod += getHistoryUnits(price, sums)
    units.claude += getUnits(CLAUDE_HISTORY_TOKENS)
    units.none += getUnits(sizeBefore)
  }

  return { costs: { mod: units.mod / UNITS_PER_DOLLAR, claude: units.claude / UNITS_PER_DOLLAR, none: units.none / UNITS_PER_DOLLAR } }
}
