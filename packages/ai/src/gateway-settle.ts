// Single responsibility: the gateway's per-call arithmetic that is not routing — a failed call's
// settle, the abort test, a cache hit's zero bill, the screened completion ceiling and the
// response cache key. Split from ./gateway at its line ceiling; ./gateway re-exports the key.

import { fingerprint, finiteCount } from '@ultimat3/core';
import type { Billed } from './billed';
import { addBilled, billedCall, exactBillOf } from './billed';
import type { BudgetLedger, BudgetReservation } from './budget';
import { bookableCost } from './cost';
import type { GenerateRequest, GenerateResult } from './provider';
import { sentBillOf, streamBillOf } from './stream-bill';
import { ZERO_USAGE } from './wire';

/**
 * A failed call's reservation: reconciled against its bill when the failure carries one — else
 * against `running`, what a stream's wire reported before it stopped — else given back.
 */
export async function settleFailure(
  ledger: BudgetLedger | undefined,
  reservation: BudgetReservation | undefined,
  error: unknown,
  running?: Billed,
): Promise<void> {
  const billed = exactBillOf(error) ?? running;
  if (billed === undefined) return ledger?.release(reservation);
  await ledger?.record(billed.usage, billed.cost, reservation);
}

/** The caller's abort — its signal, or the `AbortError` a fetch raises for it. */
export function abortedBy(request: GenerateRequest, error: unknown): boolean {
  if (request.signal?.aborted === true) return true;
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * What a call that threw was billed: its own bill, else what the wire reported before it stopped —
 * a streamed answer cut half way, whoever drained it — else, aborted once sent, its prompt.
 */
export const failedBill = (request: GenerateRequest, error: unknown): Billed | undefined =>
  exactBillOf(error) ??
  streamBillOf(request) ??
  (abortedBy(request, error) ? sentBillOf(request) : undefined);

/** The bills of one call's failed attempts, summed: each was paid, whatever the next one did. */
export interface AttemptBills {
  /** Run one attempt on a request object of its own — the running bill is keyed on that object. */
  run(
    request: GenerateRequest,
    call: (attempt: GenerateRequest) => Promise<GenerateResult>,
  ): Promise<GenerateResult>;
  /** What the attempts that threw were billed; `undefined` when none of them was. */
  failed(): Billed | undefined;
  /** `result`'s bill with theirs on top: what the ledger records for the whole call. */
  with(result: GenerateResult): Pick<Billed, 'usage' | 'cost'>;
}

export function attemptBills(): AttemptBills {
  let failed: Billed | undefined;
  return {
    async run(request, call) {
      const attempt = { ...request };
      try {
        return await call(attempt);
      } catch (error) {
        const bill = failedBill(attempt, error);
        if (bill !== undefined) failed = failed === undefined ? bill : addBilled(failed, bill);
        throw error;
      }
    },
    failed: () => failed,
    with(result) {
      const cost = result.costExact ?? result.cost;
      if (failed === undefined) return { usage: result.usage, cost };
      return addBilled(billedCall(result.usage, bookableCost(cost)), failed);
    },
  };
}

/** Whether an answer is worth serving again: a refusal is not one, nor is a turn that said nothing. */
export const isCacheable = (result: GenerateResult): boolean =>
  result.stopReason !== 'refusal' && (result.text.trim() !== '' || result.toolCalls.length > 0);

/** The stored answer as a hit delivers it: no token spent, no money, in the currency it named. */
export const freeOf = (stored: GenerateResult): GenerateResult => ({
  ...stored,
  usage: ZERO_USAGE,
  cost: { ...stored.cost, minor: 0 },
  ...(stored.costExact === undefined ? {} : { costExact: { ...stored.costExact, minor: 0 } }),
});

/**
 * The request's completion ceiling, screened at the one seam every model call in an app passes
 * through — `llm()`, `agent()`, an eval, a judge and a hand-built `generate()` alike.
 *
 * It is not the request that a `NaN` here breaks, and that is why it is refused before anything
 * else happens: `maxTokens` IS the pre-flight estimate, `want > remaining` is false for a `NaN`
 * want, and `BudgetLedger.debit` then writes it onto the ambient ledger and the per-process
 * `BudgetStore`. Both counters are `NaN` from then on, so every later comparison against them is
 * false too — one unscreened declaration turns off every actor and org ceiling in the process,
 * permanently, and reports nothing. Screened before the reservation, so the ledger never sees it.
 */
export function ceilingOf(request: GenerateRequest): number {
  return finiteCount('the AI gateway', 'maxTokens', request.maxTokens, 1);
}

/**
 * Cache key. Every field that changes the answer is in it — a key that ignores `effort` or
 * `system` would serve one prompt's answer for another — and each tool WHOLE: every `llm()` tool
 * is named `respond`, so a key over names alone served an answer shaped for an old `output` schema
 * after the schema changed. Core's `fingerprint`, so key order never splits one request in two and
 * the width is the one every other sharing key in the framework has.
 */
export function promptCacheKey(request: GenerateRequest): string {
  return fingerprint({
    model: request.model,
    system: request.system ?? '',
    messages: request.messages,
    maxTokens: request.maxTokens,
    effort: request.effort ?? 'high',
    thinking: request.thinking ?? 'adaptive',
    tools: request.tools ?? [],
    stop: request.stopSequences ?? [],
    // Only when asked for: an absent knob must leave every key written before it existed as it was.
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
    ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
    // A wire parameter changes the answer; absent leaves every older key as it was.
    ...(request.providerOptions === undefined ? {} : { providerOptions: request.providerOptions }),
  });
}
