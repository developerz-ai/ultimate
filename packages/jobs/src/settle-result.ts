// What a completed run returned, as the JSON text kept with its `onSettled` debt (J11): the ack
// writes it, the leader's re-drive reads it back. A round trip, not the value: the re-drive hands
// the hook its JSON form (a `Date` is its ISO string), or `undefined` for one JSON cannot hold.

import { logger, renderThrowable } from '@ultimat3/core';
import type { JsonValue } from '@ultimat3/schema';

/**
 * The text an ack stores for `result`, or `undefined` when there is nothing to store: the body
 * returned nothing, or a value JSON cannot hold (a cycle, a `bigint`). The debt is still owed in
 * that case and its re-drive hands the hook `undefined` — a warning says which job lost its value.
 */
export function encodeSettleResult(job: string, result: unknown): string | undefined {
  if (result === undefined) return undefined;
  try {
    const text = JSON.stringify(result);
    if (text !== undefined) return text;
  } catch (error) {
    logger.warn('jobs.on-settled.result-unstored', { job, error: renderThrowable(error) });
    return undefined;
  }
  logger.warn('jobs.on-settled.result-unstored', { job, error: 'a function or symbol' });
  return undefined;
}

/**
 * The JSON form of the value `encodeSettleResult` stored — `JSON.parse` yields nothing else — or
 * `undefined` when none was stored or it no longer parses.
 */
export function decodeSettleResult(job: string, stored: string | undefined): JsonValue | undefined {
  if (stored === undefined) return undefined;
  try {
    return JSON.parse(stored) as JsonValue;
  } catch (error) {
    logger.error('jobs.on-settled.result-unreadable', { job, error: renderThrowable(error) });
    return undefined;
  }
}
