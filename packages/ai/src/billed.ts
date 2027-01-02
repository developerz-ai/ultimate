// Single responsibility: what a model call, or a whole run, was BILLED before it failed — the
// shape it travels in on a thrown error's `meta.billed`, the reader a job uses to store it, and
// the arithmetic that adds one call to a run.
//
// It exists because a failure after the provider answered is not free: a truncated answer, tool
// arguments that would not parse, a schema no repair turn satisfied — each was generated and
// charged for. A job that only sees the error would otherwise have to guess what the attempt cost.

import { isUltimateError } from '@ultimat3/core';
import type { Money } from '@ultimat3/money';
import { addMoney } from './cost';
import type { TokenUsage } from './provider';
import { addTokens, readTokens } from './token-usage';

/** The `meta` key every failure after a provider answered carries its bill under. */
export const BILLED_META = 'billed';

export interface Billed {
  /** Summed over every provider call that ANSWERED — the provider's own counts. */
  readonly usage: TokenUsage;
  /**
   * The price of `usage`, rounded up once to the currency's minor unit. Exact instead, with a
   * `scale`, as soon as an answer from beneath the run is in it: a tool that asked another model, a
   * `fallbackModels` model, everything `meteredRun` sums. `scale` is the decimal place `minor`
   * counts, so the two are read together: `{ minor: 250000, currency: 'USD', scale: 8 }` is a
   * quarter of a cent, and `roundUpCost(cost)` is it in cents.
   */
  readonly cost: Money;
  /** Provider calls that answered and are counted above. */
  readonly calls: number;
  /**
   * Provider calls that were started and never reported usage: aborted by the caller or a
   * deadline, cut mid-stream, or failed in transport. What they cost CANNOT be known from here —
   * a provider may bill the tokens it generated before the socket closed, and usage is the last
   * thing a response carries. Zero means the figures above are the whole bill.
   */
  readonly unsettled: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isScale = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 15;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** What an error carried before a run wrote its total there: a provider may throw one object again. */
const thrownWith = new WeakMap<object, unknown>();

function metaBill(error: unknown): unknown {
  if (!isUltimateError(error)) return undefined;
  try {
    return error.meta?.[BILLED_META];
  } catch {
    return undefined;
  }
}

const thrownMetaBill = (error: unknown): unknown =>
  isUltimateError(error) && thrownWith.has(error) ? thrownWith.get(error) : metaBill(error);

/**
 * What `error` says was billed, or `undefined` when it carries no bill — it was thrown before any
 * provider answered, or it is not one of this package's failures. Total: the value came out of a
 * `catch`, and `meta` is data an app stores and reads back, so every field is checked.
 *
 * One object holds one bill, of the run that failed with it LAST: one abort reason ends every run that hears it,
 * and is what each of them throws. Read it where that run is caught; of runs at once, `meteredRun` around them
 * knows the sum.
 */
export function billedOf(error: unknown): Billed | undefined {
  return billIn(metaBill(error));
}

/**
 * `billedOf(error)` as the error was THROWN, without the total a run wrote on it since: what one
 * provider call was billed. For whoever goes on adding, where a total would count a run twice.
 */
export const thrownBillOf = (error: unknown): Billed | undefined => billIn(thrownMetaBill(error));

/**
 * Write a run's `total` where `billedOf` reads it, and none where the run was billed nothing: what stands
 * there then is the total of another run that threw the same object. In place rather than on a wrapper or a
 * copy: that would be a second error with a different stack, every reader upstream matches on the ORIGINAL's
 * code, and whoever aborted asks whether what came back is their own reason (`error === signal.reason`).
 */
export function writeTotal(error: unknown, total: Billed | undefined): void {
  if (!isUltimateError(error)) return;
  if (total === undefined && !thrownWith.has(error)) return;
  if (!thrownWith.has(error)) thrownWith.set(error, metaBill(error));
  try {
    const { [BILLED_META]: _before, ...meta } = error.meta ?? {};
    Reflect.set(error, 'meta', total === undefined ? meta : { ...meta, [BILLED_META]: total });
  } catch {
    // A frozen error keeps the meta it was thrown with.
  }
}

function billIn(raw: unknown): Billed | undefined {
  const record = asRecord(raw);
  const usage = readTokens(record?.['usage']);
  const cost = moneyIn(record?.['cost']);
  if (record === undefined || usage === undefined || cost === undefined) return undefined;
  if (!isCount(record['calls']) || !isCount(record['unsettled'])) return undefined;
  return { usage, cost, calls: record['calls'], unsettled: record['unsettled'] };
}

function moneyIn(raw: unknown): Money | undefined {
  const cost = asRecord(raw);
  if (!isCount(cost?.['minor']) || typeof cost['currency'] !== 'string') return undefined;
  return {
    minor: cost['minor'],
    currency: cost['currency'],
    // The scale travels with the amount: an exact cost read without it is a million times over.
    ...(isScale(cost['scale']) ? { scale: cost['scale'] } : {}),
  };
}

/**
 * `thrownBillOf(error)` with its cost before it was rounded up, for a ledger and a run's meter. Never
 * handed to an app, which reads the unit `billedOf` answers.
 */
export function exactBillOf(error: unknown): Billed | undefined {
  const bill = thrownBillOf(error);
  const exact = moneyIn(asRecord(thrownMetaBill(error))?.['costExact']);
  return bill === undefined || exact === undefined ? bill : { ...bill, cost: exact };
}

/** One answered call, as a bill. A refusal's keeps `costExact` beside it, for `exactBillOf`. */
export function billedCall(usage: TokenUsage, cost: Money, costExact?: Money): Billed {
  const exact = costExact === undefined ? {} : { costExact };
  return { usage, cost, ...exact, calls: 1, unsettled: 0 };
}

/**
 * `bill` among `bills`, one kept per currency: amounts of two cannot be added, and which is the
 * run's own is known only where its total is made (`runTotal`).
 */
export function withBill(bills: readonly Billed[], bill: Billed): readonly Billed[] {
  const same = bills.find((one) => one.cost.currency === bill.cost.currency);
  return same === undefined
    ? [...bills, bill]
    : bills.map((one) => (one === same ? addBilled(one, bill) : one));
}

/**
 * Two bills as one. A cost in another currency cannot be added and is left out of the sum — except
 * a zero, which carries no currency worth keeping: an unsettled call's placeholder never decides it.
 */
export function addBilled(a: Billed, b: Billed): Billed {
  return {
    usage: addTokens(a.usage, b.usage),
    cost:
      a.cost.currency === b.cost.currency
        ? addMoney(a.cost, b.cost)
        : a.cost.minor === 0
          ? b.cost
          : a.cost,
    calls: a.calls + b.calls,
    unsettled: a.unsettled + b.unsettled,
  };
}
