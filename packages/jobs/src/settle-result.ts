// What a completed run returned, as the JSON text kept with its `onSettled` debt (J11): the ack
// writes it, the leader's re-drive reads it back, so the hook is handed the same value either way.

import { logger, renderThrowable } from '@ultimat3/core';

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

/** The value `encodeSettleResult` stored, or `undefined` when none was or it no longer parses. */
export function decodeSettleResult(job: string, stored: string | undefined): unknown {
  if (stored === undefined) return undefined;
  try {
    return JSON.parse(stored) as unknown;
  } catch (error) {
    logger.error('jobs.on-settled.result-unreadable', { job, error: renderThrowable(error) });
    return undefined;
  }
}
