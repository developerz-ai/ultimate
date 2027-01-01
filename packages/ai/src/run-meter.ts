// Single responsibility: one run's meter — every provider call an `llm()` or an `agent()` makes
// goes through it, so the run always knows what it was billed, and a failure can say so.
//
// The ledger is not the place to read this from: a ledger is shared (a job's scope, an org's
// window), and the question a failed job asks is about THIS run.

import { asyncContext, isUltimateError } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';
import type { AgentRunUsage } from './agent-usage';
import { addUsage } from './agent-usage';
import type { Billed } from './billed';
import { addBilled, BILLED_META, billedCall, billedOf, exactBillOf, withBill } from './billed';
import { roundUpCost } from './cost';
import type { ModelFallback } from './model-fallback';
import { withAttemptSink } from './model-fallback';
import type { GenerateResult } from './provider';
import { isSchemaMiss } from './schema-miss';
import { ZERO_USAGE } from './wire';

export interface RunMeter {
  /**
   * Run and await one provider call. Until it reports usage it is UNSETTLED: an abort, a deadline
   * or a transport failure leaves it that way, and its bill cannot be known from here. A thunk, so
   * the call STARTS inside this meter: a `fallbackModels` chain in it reports each model it falls
   * over from to this meter alone (`withAttemptSink`), however many calls share a thrown object.
   */
  call(work: () => Promise<GenerateResult>): Promise<GenerateResult>;
  /** The run so far, re-priced from the summed usage — `undefined` before the first answer. */
  total(): AgentRunUsage | undefined;
  /** The run's bill, or `undefined` when no provider call was ever started. */
  billed(): Billed | undefined;
  /**
   * What the run was billed BESIDE `total()`, added and never re-priced: runs underneath this one —
   * a tool that itself calls `llm()` or an `agent()` — answers a `fallbackModels` model gave, and
   * the bills of calls that failed and the run went on past (a model a chain fell over from after
   * it had billed, an answer discarded and asked for again). Their failures are read by the model as
   * tool results, or swallowed by the retry, so this is the only way that spend reaches the run.
   * One bill per currency at most of each kind: a sum over two would have to drop one of them.
   */
  below(): readonly Billed[];
  /** Run `fn` with this meter as the one nested runs report to. */
  within<T>(fn: () => T): T;
  /**
   * `error`, carrying the run's bill on `meta.billed`. Returned for a `throw`, never thrown here.
   * Only an `UltimateError` has a `meta` to carry it; anything else is returned untouched (the
   * ledger still holds the bill).
   */
  fail(error: unknown): unknown;
}

// The meter of the run in flight, so a run started underneath it can report upward.
const meters = asyncContext<{ report(bill: Billed, read?: Money): void }>('an AI run meter');

/** Errors a nested meter already reported upward: their `meta.billed` must not be added again. */
const reported = new WeakSet<object>();

export function runMeter(): RunMeter {
  const parent = meters.get();
  let nested: readonly Billed[] = [];
  /**
   * Currencies whose sum an app is handed exact: a bill it reads with a `scale` went into them.
   * Every bill here is exact; the others are rounded up, once, when the sum is handed out.
   */
  const scaled = new Set<string>();
  const readAs = (cost: Money): void => {
    if (cost.scale !== undefined) scaled.add(cost.currency);
  };
  /** `read`: the cost an app gets for `bill` by itself, when that is not the exact one. */
  const report = (bill: Billed, read: Money = bill.cost): void => {
    nested = withBill(nested, bill);
    readAs(read);
    parent?.report(bill, read);
  };
  let own: AgentRunUsage | undefined;
  let calls = 0;
  let unsettled = 0;
  // Bills that arrived ON an error and were not priced by this meter: a provider's
  // `X_LLM_TOOL_ARGUMENTS_INVALID`, or a nested run's failure passing through.
  let carried: readonly Billed[] = [];
  const counted = new WeakSet<object>();

  /**
   * A model a chain fell over from, as it happens — an attempt too, never free: its bill when its
   * failure carried one, else one unsettled call. The model that ends the walk is the call's own
   * answer or throw, counted below.
   */
  const fellOver = (attempt: ModelFallback): void => {
    const bill = attempt.billed ?? UNSETTLED_CALL;
    if (attempt.billed === undefined) unsettled += 1;
    else {
      carried = withBill(carried, bill);
      readAs(bill.cost);
    }
    parent?.report(bill);
  };

  /** `again`: a call of this meter's own threw it, and every call is a bill, whatever object it throws. */
  const absorb = (error: unknown, again = false): void => {
    const billed = billedOf(error);
    if (billed === undefined || typeof error !== 'object' || error === null) return;
    if ((!again && counted.has(error)) || reported.has(error)) return;
    counted.add(error);
    carried = withBill(carried, exactBillOf(error) ?? billed);
    readAs(billed.cost);
  };

  /** The run's own answers first: where currencies differ, a bill can only state the first one's. */
  const billed = (): Billed | undefined => {
    const beside = [...carried, ...nested];
    if (calls === 0 && unsettled === 0 && beside.length === 0) return undefined;
    const cost = own?.costExact ?? { minor: 0, currency: 'USD' };
    const direct: Billed = { usage: own?.usage ?? ZERO_USAGE, cost, calls, unsettled };
    const sum = beside.reduce(addBilled, direct);
    return scaled.has(sum.cost.currency) ? sum : { ...sum, cost: roundUpCost(sum.cost) };
  };

  return {
    async call(work) {
      unsettled += 1;
      try {
        const result = await withAttemptSink(fellOver, work);
        unsettled -= 1;
        if (fellOverTo(result)) {
          // Answered by a `fallbackModels` model: billed at ITS price, apart — `own` is re-priced
          // as one model, and summing a fallback's tokens into it charged them at the primary's.
          report(billedCall(result.usage, result.costExact ?? result.cost));
        } else {
          calls += 1;
          own = addUsage(own, result);
          parent?.report(billedCall(result.usage, result.costExact ?? result.cost));
        }
        return result;
      } catch (error) {
        // The provider answered and billed, then the answer could not be used: settled after all.
        const bill = exactBillOf(error);
        if (bill !== undefined) {
          unsettled -= 1;
          absorb(error, true);
          // A missed schema is an answer the run asks for again, so a parent reads it as one.
          parent?.report(bill, isSchemaMiss(error) ? bill.cost : billedOf(error)?.cost);
        } else {
          // Never answered: its bill cannot be known, so it travels up as a count. Without this a
          // caught failure, or one beside a sibling that settled, vanished from the parent's total.
          parent?.report(UNSETTLED_CALL);
        }
        throw error;
      }
    },
    total: () => own,
    billed,
    below: () => [...carried, ...nested],
    within: (fn) => meters.run({ report }, fn),
    fail(error) {
      absorb(error);
      // Everything this run was billed already reached the parent call by call.
      if (parent !== undefined && typeof error === 'object' && error !== null) reported.add(error);
      const bill = billed();
      if (bill === undefined || !isUltimateError(error)) return error;
      // An error is thrown once, by the run it failed, and `meta` is a plain own property the
      // constructor assigned. Written in place rather than wrapped: a wrapper would be a second
      // error with a different stack, and every reader upstream matches on the ORIGINAL's code.
      try {
        Reflect.set(error, 'meta', { ...error.meta, [BILLED_META]: bill });
      } catch {
        // A frozen error keeps the meta it was thrown with.
      }
      return error;
    },
  };
}

/**
 * One bill across every `llm()` and `agent()` call `fn` makes, however deep they nest — what a
 * job reads to say what its run cost. A throw is rethrown carrying the total on `meta.billed`
 * (`billedOf(error)`); `billed` is `undefined` when no provider call was ever started. A meter,
 * not a ledger: it refuses nothing.
 */
export async function meteredRun<T>(
  fn: () => T | Promise<T>,
): Promise<{ readonly value: T; readonly billed: Billed | undefined }> {
  const meter = runMeter();
  try {
    const value = await meter.within(fn);
    return { value, billed: meter.billed() };
  } catch (error) {
    throw meter.fail(error);
  }
}

/** Answered on a fallback, not the model asked for. */
const fellOverTo = (result: GenerateResult): boolean => (result.fallbacks?.length ?? 0) > 0;

/** One started call that never reported usage: counted, never priced. */
const UNSETTLED_CALL: Billed = {
  usage: ZERO_USAGE,
  cost: { minor: 0, currency: 'USD' },
  calls: 0,
  unsettled: 1,
};
