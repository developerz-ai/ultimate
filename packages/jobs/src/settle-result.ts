// The explicitly selected completion data kept with an onSettled debt. Validate the projection
// before storing it so values JSON would silently change never reach the replay hook.

import { logger } from '@ultimat3/core';
import { type JsonValue, jsonSchema } from '@ultimat3/schema';

const replayValue = jsonSchema();

/**
 * The text an ack stores after applying the job's projection. A failed projection or validation
 * leaves the debt owed without replay data. Diagnostic text never comes from the result.
 */
export function encodeSettleResult(
  job: string,
  project: (result: unknown) => unknown,
  result: unknown,
): string | undefined {
  try {
    const projected = project(result);
    if (projected === undefined) return undefined;
    const checked = replayValue.safeParse(projected);
    if (checked.issues === undefined) return JSON.stringify(checked.value);
  } catch {
    // A projection can fail or expose a caller-supplied exception. Report the fixed reason below.
  }
  logger.warn('jobs.on-settled.result-unstored', { job, error: 'invalid settlement replay data' });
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
  } catch {
    logger.error('jobs.on-settled.result-unreadable', { job, error: 'invalid stored replay JSON' });
    return undefined;
  }
}
