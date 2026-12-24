// When the pg driver sends the second statement of an ending: the one that ends a run an edit waits on
// and starts the edit in the same write. `driver-pg-next-run.job.test.ts` proves the statements; this
// pins which is sent, when, and with what. `driver-pg.test.ts` pins the settle that lands at once.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { installLogSink } from '@ultimat3/core';
import { postgresJobDriver } from './driver-pg';
import { SQL_BURY_NEXT } from './driver-pg-next-run-sql';
import type { JobRow } from './driver-pg-rows';
import { SQL_ACK_NEXT, SQL_NACK_NEXT } from './driver-pg-settle-sql';
import { SQL_ACK, SQL_CLAIM, SQL_NACK } from './driver-pg-sql';

const ROW: JobRow = {
  id: 'job-1',
  name: 'send',
  queue: 'default',
  input: {},
  idempotency_key: 'k',
  run_id: 'run-1',
  attempt: 3,
  max_attempts: 3,
  state: 'dead',
  tenant_id: null,
  last_error: null,
  claimed_by: null,
  claims: 3,
  run_at: 1,
  visible_at: null,
  created_at: 1,
  updated_at: 1,
};

/** A claim that answers `rows`, and what its second statement does about the one to bury. */
const claiming = (rows: readonly unknown[], bury: () => Promise<readonly unknown[]>) => {
  const asked: (readonly unknown[])[] = [];
  const buried: string[] = [];
  const executor: PgExecutor = {
    query<R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> {
      if (sql === SQL_BURY_NEXT) asked.push(params);
      const answer = sql === SQL_CLAIM ? Promise.resolve(rows) : bury();
      return answer as Promise<readonly unknown[]> as Promise<readonly R[]>;
    },
  };
  const claim = () =>
    postgresJobDriver({ executor }).claim({
      queues: ['default'],
      limit: 5,
      visibilityTimeoutMs: 30_000,
      workerId: 'w1',
      dropExhausted: ['unkept'],
      settleOwed: ['hooked'],
      onExhausted: (dead) => buried.push(...dead.map((each) => `${each.id}:${each.state}`)),
    });
  return { asked, buried, claim };
};

const FOLLOWED = { id: 'job-1', followed: true };

describe('pg: an ending an edit may be waiting on', () => {
  test('an ending that matched no row is asked once more, for a run an edit waits on', async () => {
    const calls: { readonly sql: string; readonly params: readonly unknown[] }[] = [];
    const executor: PgExecutor = {
      query: (sql, params) => {
        calls.push({ sql, params });
        return Promise.resolve([]);
      },
    };
    const driver = postgresJobDriver({ executor });
    const by = { workerId: 'w1', claim: 1 };
    expect(await driver.ack('job-1', by)).toBe(false);
    expect(await driver.nack('job-2', { ...by, delayMs: 0, fail: true })).toBe(false);
    // A retry and a sleep end nothing, so nothing could be waiting on them.
    expect(await driver.nack('job-3', { ...by, delayMs: 0, error: 'boom' })).toBe(false);
    expect(await driver.nack('job-4', { ...by, delayMs: 0, park: true })).toBe(false);
    expect(calls.map((call) => [call.params[0], call.sql])).toEqual([
      ['job-1', SQL_ACK],
      ['job-1', SQL_ACK_NEXT],
      ['job-2', SQL_NACK],
      ['job-2', SQL_NACK_NEXT],
      ['job-3', SQL_NACK],
      ['job-4', SQL_NACK],
    ]);
    // The same bindings: whichever statement ends the row, it is the same ending.
    expect(calls[1]?.params).toEqual(calls[0]?.params);
    expect(calls[3]?.params).toEqual(calls[2]?.params);
  });

  test('a burial an edit waits on is the claim`s second statement, and reported as the others', async () => {
    const { asked, buried, claim } = claiming([FOLLOWED], () => Promise.resolve([ROW]));
    expect(await claim()).toEqual([]);
    expect(buried).toEqual(['job-1:dead']);
    expect(asked).toEqual([['job-1', ['unkept'], ['hooked']]]);
  });

  test('one that fails costs the work claimed beside it nothing, and is said', async () => {
    const lines: string[] = [];
    const restore = installLogSink((line) => {
      lines.push(line);
    });
    try {
      const running = { ...ROW, id: 'job-2', state: 'running', claimed_by: 'w1', attempt: 1 };
      const dead = { ...ROW, id: 'job-3' };
      const { buried, claim } = claiming([FOLLOWED, running, dead], () =>
        Promise.reject(new TypeError('connection reset')),
      );
      expect((await claim()).map((job) => job.id)).toEqual(['job-2']);
      expect(buried).toEqual(['job-3:dead']);
    } finally {
      restore();
    }
    expect(lines.filter((line) => line.includes('jobs.claim.burial-failed'))).toHaveLength(1);
    expect(lines.join()).toContain('job-1');
  });

  test('with nothing beside it, the failure is the claim`s own', async () => {
    const { claim } = claiming([FOLLOWED], () => Promise.reject(new TypeError('connection reset')));
    await expect(claim()).rejects.toThrow('connection reset');
  });
});
