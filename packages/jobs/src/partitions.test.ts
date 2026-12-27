// `partitions()` as declared: a job plus its `.schedule` task, daily in UTC unless told otherwise,
// and a run with no partitioned entity registered touches no database at all.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import { DbError } from '@ultimat3/db';
import { clearRegistry, entity, timestamp, uuid } from '@ultimat3/entity';
import type { ClaimedJob } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { AnyJobHandle } from './job';
import { getJob, resetJobs } from './job';
import type { PartitionsInput } from './partitions';
import { DEFAULT_PARTITIONS_CRON, partitionedEntities, partitions } from './partitions';
import { DEFAULT_RETRY } from './retry';
import { nextRetryForError } from './retry-classification';
import { getTask, resetTasks } from './task';

afterEach(() => {
  resetJobs();
  resetTasks();
  clearRegistry();
});

/** One run of `maintain` for `input`, through a memory queue. */
async function runOnce(maintain: AnyJobHandle, input: PartitionsInput) {
  const driver = memoryJobDriver();
  await driver.enqueue({
    name: maintain.name,
    queue: maintain.queue,
    input,
    idempotencyKey: maintain.name,
    maxAttempts: 1,
  });
  const [claimed] = await driver.claim({
    queues: [maintain.queue],
    limit: 1,
    visibilityTimeoutMs: 30_000,
    workerId: 'w1',
  });
  const ctx = ctxOf({ role: 'worker', actor: userActor({ id: 'worker-1' }) });
  return executeJob({ driver, claimed: claimed as ClaimedJob, handle: maintain, ctx });
}

describe('partitions()', () => {
  test('a job and its daily UTC schedule, both registered under the declared name', () => {
    const maintain = partitions();
    expect(getJob('partitions')).toBe(maintain);
    expect(getTask('partitions.schedule')).toBe(maintain.schedule);
    expect(maintain.schedule.cron).toBe(DEFAULT_PARTITIONS_CRON);
    expect(maintain.schedule.tz).toBe('UTC');
    const hourly = partitions({ name: 'hourly-parts', cron: '5 * * * *', tz: 'Europe/Berlin' });
    expect(hourly.schedule.cron).toBe('5 * * * *');
    expect(hourly.schedule.tz).toBe('Europe/Berlin');
  });

  test('only entities declaring partitionBy are maintained; none means an empty report', async () => {
    entity('pt_plain', { columns: { id: uuid().primaryKey() } });
    expect(partitionedEntities()).toEqual([]);
    const maintain = partitions({ name: 'pt.partitions' }) as AnyJobHandle;
    expect((await runOnce(maintain, {})).result).toEqual({ tables: [] });
  });

  test('a partitioned entity is among them, beside a plain one that is not', () => {
    entity('pt_plain', { columns: { id: uuid().primaryKey() } });
    entity('pt_events', {
      columns: { id: uuid(), at: timestamp() },
      primaryKey: ['id', 'at'],
      partitionBy: { column: 'at', interval: 'month', ahead: 1, retain: { after: '20d' } },
    });
    expect(partitionedEntities().map((described) => described.table)).toEqual(['pt_events']);
  });

  test('two runs that meet are retried: every code the other one can cause leaves the attempts', () => {
    for (const code of [
      'X_DB_SCHEMA_STALE',
      'X_DB_STATEMENT_FAILED',
      'X_DB_LOCK_TIMEOUT',
      'X_DB_SERIALIZATION_FAILURE',
    ] as const) {
      const met = new DbError({ code, cause: 'the other run', fix: 'x jobs --json' });
      expect([code, nextRetryForError(DEFAULT_RETRY, 1, met).retry]).toEqual([code, true]);
    }
  });

  test('a `from` that is no instant fails the run naming it, before any table is read', async () => {
    const maintain = partitions({ name: 'pt.from' }) as AnyJobHandle;
    const refused = await runOnce(maintain, { from: 'last spring' });
    expect(refused.outcome).not.toBe('done');
    expect(String(refused.error)).toContain('from "last spring" is no ISO instant');
    expect((await runOnce(maintain, { from: '2025-01-01T00:00:00.000Z' })).result).toEqual({
      tables: [],
    });
  });
});
