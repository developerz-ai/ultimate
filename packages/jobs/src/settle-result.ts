// The explicitly selected completion data kept with an onSettled debt. Validate the projection
// before storing it and again before replay, when the job's schema may have changed.

import { logger } from '@ultimat3/core';
import { type JsonValue, jsonSchema, parse, type StandardSchemaV1 } from '@ultimat3/schema';
import type { JobReplayProjection } from './job-types';

const replayValue = jsonSchema();

const validated = (schema: StandardSchemaV1, value: unknown): JsonValue =>
  parse(replayValue, parse(schema, value));

/**
 * The text an ack stores after applying the job's projection. A failed projection or validation
 * leaves the debt owed without replay data. Diagnostic text never comes from the result.
 */
export function encodeSettleResult(
  job: string,
  replay: JobReplayProjection<unknown, unknown>,
  result: unknown,
): string | undefined {
  try {
    const projected = replay.project(result);
    if (projected === undefined) return undefined;
    return JSON.stringify(validated(replay.schema, projected));
  } catch {
    // A projection can fail or expose a caller-supplied exception. Report the fixed reason below.
  }
  logger.warn('jobs.on-settled.result-unstored', { job, error: 'invalid settlement replay data' });
  return undefined;
}

/**
 * The stored projection as the current hook expects it, or `undefined` when it no longer fits.
 */
export function decodeSettleResult(
  job: string,
  schema: StandardSchemaV1,
  stored: string | undefined,
): JsonValue | undefined {
  if (stored === undefined) return undefined;
  try {
    return validated(schema, JSON.parse(stored) as unknown);
  } catch {
    logger.error('jobs.on-settled.result-unreadable', {
      job,
      error: 'stored replay data did not match its schema',
    });
    return undefined;
  }
}
