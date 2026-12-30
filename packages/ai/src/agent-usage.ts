// Single responsibility: a run's running token and money total, across its turns and its
// continuations.

import type { Money } from '@ultimat3/money';
import type { AgentTranscript } from './agent-continue';
import type { Billed } from './billed';
import { addMoney, compareMoney, costOf, exactCostOf, roundUpCost } from './cost';
import type { ModelId } from './models';
import type { GenerateResult, TokenUsage } from './provider';
import { addTokens } from './token-usage';

/** The run so far, this turn included. */
export interface AgentRunUsage {
  readonly usage: TokenUsage;
  /** In the currency's minor units, rounded up ONCE over the whole run — never a sum of turns. */
  readonly cost: Money;
  /** The same figure exactly, as `Money` at a finer `scale` (`exactCostOf`). */
  readonly costExact: Money;
}

const ZERO: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

/** `usage` on `model`, priced once: each turn's own cost is rounded up, and ten round-ups is not the price of the run. */
const priced = (model: ModelId, usage: TokenUsage): AgentRunUsage => ({
  usage,
  cost: costOf(model, usage),
  costExact: exactCostOf(model, usage),
});

/** The run's total after one more turn, re-priced from the summed usage. */
export function addUsage(total: AgentRunUsage | undefined, result: GenerateResult): AgentRunUsage {
  return priced(result.model, addTokens(total?.usage ?? ZERO, result.usage));
}

/** What a handle says a run has spent: its tokens, and their price where they do not say it. */
export type SpentBefore = Pick<AgentTranscript, 'usage' | 'cost'>;

/**
 * `run` as its handle carries it. The exact cost goes in only when `usage` at the run's own rate is
 * NOT what it cost — a fallback's answer, a tool that called another model — so every other handle
 * is the one it always was, and one with no cost in it (33.4's) is priced from its tokens as before.
 */
export function spentIn(model: ModelId, { usage, costExact }: AgentRunUsage): SpentBefore {
  return compareMoney(exactCostOf(model, usage), costExact) === 0
    ? { usage }
    : { usage, cost: costExact };
}

/** What earlier calls spent plus this one's own: a price already known is added, never re-made. */
function continuedAt(model: ModelId, prior: SpentBefore, own: TokenUsage): AgentRunUsage {
  const usage = addTokens(prior.usage, own);
  const spent = exactCostOf(model, own);
  if (prior.cost === undefined || prior.cost.currency !== spent.currency) {
    return priced(model, usage);
  }
  const costExact = addMoney(prior.cost, spent);
  return { usage, cost: roundUpCost(costExact), costExact };
}

/**
 * A run's total across its continuations: what the handle already held plus what this call used,
 * priced once from the sum.
 */
export function runTotal(
  model: ModelId,
  prior: SpentBefore | undefined,
  own: { readonly usage: TokenUsage } | undefined,
  /** What runs underneath were billed (`RunMeter.below`): another model's price, so ADDED, never re-priced. */
  below: readonly Billed[] = [],
): AgentRunUsage {
  const base = continuedAt(model, prior ?? { usage: ZERO }, own?.usage ?? ZERO);
  if (below.length === 0) return base;
  // Every token counts; a cost in another currency cannot be added, and is left out. The sum is
  // exact and rounded up once: rounded part by part, two quarters of a cent read as two cents.
  const usage = below.reduce((sum, bill) => addTokens(sum, bill.usage), base.usage);
  const costExact = below
    .filter((bill) => bill.cost.currency === base.costExact.currency)
    .reduce((sum, bill) => addMoney(sum, bill.cost), base.costExact);
  return { usage, cost: roundUpCost(costExact), costExact };
}

/**
 * The model a run's OWN usage is priced on after `result`: the one the call asked for. A turn that
 * fell over to a `fallbackModels` model answered at that model's price, billed apart
 * (`RunMeter.below`), so it must not re-price the rest.
 */
export const pricedOn = (result: GenerateResult): ModelId =>
  result.fallbacks?.[0]?.model ?? result.model;
