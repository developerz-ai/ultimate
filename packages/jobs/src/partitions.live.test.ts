// `partitions()` on a real server: the migration makes this month and next; the job, its clock moved
// a month at a time, makes the next one ahead each time and drops the partition `retain` expired —
// a second run at the same instant changes nothing, and two that overlap both complete. Skips unless
// `TEST_DATABASE_URL`.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  frozenClock,
  probeDatabaseName,
  sweepProbeDatabases,
  userActor,
} from '@ultimat3/core';
import type { PostgresClient, ReservableClient } from '@ultimat3/db';
import {
  dbExecutor,
  generateMigration,
  maintainPartitions,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import { clearRegistry, entity, text, timestamp, uuid } from '@ultimat3/entity';
import type { ClaimedJob } from './driver';
import { memoryJobDriver } from './driver-memory';
import { executeJob } from './execute';
import type { AnyJobHandle } from './job';
import { resetJobs } from './job';
import { partitionedEntities, partitions } from './partitions';
import { resetTasks } from './task';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const DAY_MS = 86_400_000;

const events = entity('pl_events', {
  columns: { id: uuid(), at: timestamp(), kind: text() },
  primaryKey: ['id', 'at'],
  partitionBy: { column: 'at', interval: 'month', ahead: 1, retain: { after: '20d' } },
});

/** The server's now: the migration judged its first partitions by it, not by the test's clock. */
let serverNow = new Date(0);

/** The first instant of the UTC month `offset` months from the server's (the migration's) now. */
const monthStart = (offset: number): Date =>
  new Date(Date.UTC(serverNow.getUTCFullYear(), serverNow.getUTCMonth() + offset, 1));
const midMonth = (offset: number): Date => new Date(monthStart(offset).getTime() + 14 * DAY_MS);
const suffix = (at: Date): string =>
  `pl_events_p${at.toISOString().slice(0, 10).replaceAll('-', '')}`;

const probeUrl = (name: string): string => {
  const parsed = new URL(url ?? 'postgres://localhost/postgres');
  parsed.pathname = `/${name}`;
  return parsed.toString();
};

afterAll(() => {
  clearRegistry();
  resetJobs();
  resetTasks();
});

describe.skipIf(!hasPostgres)('live · postgres · partitions()', () => {
  let admin: PostgresClient;
  let client: PostgresClient;
  let probeDb: string;

  beforeAll(() => {
    admin = postgresClient({ url: url ?? '', role: 'web', profile: { max: 1 } });
  });

  beforeEach(async () => {
    // Both cases detach partitions, so neither can start from the other's migrated table.
    const database = probeDatabaseName('x_partitions_live');
    probeDb = database;
    client = postgresClient({ url: probeUrl(database), role: 'web', profile: { max: 2 } });
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      database,
    );
    await admin.execute(raw(`create database ${database}`));
    const { up } = generateMigration({ entities: [events.$describe()], name: 'partitioned' });
    // Transaction-stable now() keeps the anchor and the migration in the same UTC month.
    serverNow = await withTransaction(
      async (tx) => {
        for (const statement of statementsOf(up)) await tx.execute(raw(statement));
        const row = await tx.one<{ ms: string }>(
          raw('select floor(extract(epoch from now()) * 1000)::bigint::text as ms'),
        );
        return new Date(Number(row?.ms));
      },
      { client },
    );
    setDbClient(client);
  }, 60_000);

  afterEach(async () => {
    setDbClient(undefined);
    try {
      await client.close();
    } finally {
      await admin.execute(raw(`drop database if exists ${probeDb} with (force)`));
    }
  });

  afterAll(() => admin.close());

  const children = async (): Promise<readonly string[]> =>
    (
      await client.query<{ name: string }>(
        raw(
          "select c.relname::text as name from pg_inherits h join pg_class c on c.oid = h.inhrelid where h.inhparent = 'pl_events'::regclass order by 1",
        ),
      )
    ).map((row) => row.name);

  test('the clock moving a month at a time makes the next partition and drops the expired', async () => {
    const clock = frozenClock(midMonth(0));
    const maintain = partitions({ name: 'pl.partitions', clock });
    expect(maintain.schedule.name).toBe('pl.partitions.schedule');
    const run = async (input: { readonly from?: string } = {}) => {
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
      const execution = await executeJob({
        driver,
        claimed: claimed as ClaimedJob,
        handle: maintain as AnyJobHandle,
        ctx,
      });
      expect(execution.outcome).toBe('completed');
      return execution.result;
    };

    // The migration already made this month and the next: nothing to do.
    expect(await run()).toEqual({ tables: [{ table: 'pl_events', created: [], dropped: [] }] });
    expect(await children()).toEqual([suffix(monthStart(0)), suffix(monthStart(1))]);

    clock.set(midMonth(1));
    expect(await run()).toEqual({
      tables: [{ table: 'pl_events', created: [suffix(monthStart(2))], dropped: [] }],
    });

    clock.set(midMonth(2));
    expect(await run()).toEqual({
      tables: [
        { table: 'pl_events', created: [suffix(monthStart(3))], dropped: [suffix(monthStart(0))] },
      ],
    });
    expect(await run()).toEqual({ tables: [{ table: 'pl_events', created: [], dropped: [] }] });
    expect(await children()).toEqual([
      suffix(monthStart(1)),
      suffix(monthStart(2)),
      suffix(monthStart(3)),
    ]);

    // Before a backfill copies old rows in: `from` creates every partition back to the oldest
    // row's and sweeps nothing, so the month retention just dropped comes back for the copy.
    const oldest = new Date(monthStart(-2).getTime() + 9 * DAY_MS);
    expect(await run({ from: oldest.toISOString() })).toEqual({
      tables: [
        {
          table: 'pl_events',
          created: [suffix(monthStart(-2)), suffix(monthStart(-1)), suffix(monthStart(0))],
          dropped: [],
        },
      ],
    });
  });

  /** The pool, but the first detach is sent once both runs have come to it: one, and then the other. */
  const meetingAtTheDetach = (): ReservableClient => {
    const [both, done] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let asked = 0;
    return {
      query: (fragment) => client.query(fragment),
      one: (fragment) => client.one(fragment),
      reserve: () => client.reserve(),
      execute: async (fragment) => {
        if (!/ detach partition .* concurrently$/.test(fragment.text)) {
          return client.execute(fragment);
        }
        asked += 1;
        if (asked === 1) {
          await both.promise;
          return client.execute(fragment).finally(done.resolve);
        }
        both.resolve();
        await done.promise;
        return client.execute(fragment);
      },
    };
  };

  // Each has judged and marked one partition, and one of them finds it gone: its next attempt does the
  // rest, or finds nothing left.
  test('two runs that overlap both complete, the one that lost a partition by its retry', async () => {
    const clock = frozenClock(midMonth(2));
    const retry = { attempts: 5, backoff: 'fixed', delay: 1_000, jitter: 'none' } as const;
    const refused: string[] = [];
    // A retry comes after its delay, when what it met is over. This queue's clock is moved by hand, so
    // that is said here: two that retried at once would meet at each partition, until one gives up.
    let before: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(retried: boolean, attempt: () => Promise<T>): Promise<T> => {
      const run = retried ? before.then(attempt) : attempt();
      before = Promise.allSettled([before, run]);
      return run;
    };
    const untilCompleted = async (handle: AnyJobHandle): Promise<void> => {
      const queueClock = frozenClock(clock.now());
      const driver = memoryJobDriver({ clock: queueClock });
      const { name, queue } = handle;
      await driver.enqueue({ name, queue, input: {}, idempotencyKey: name, maxAttempts: 5 });
      for (;;) {
        const [claimed] = await driver.claim({
          queues: [queue],
          limit: 1,
          visibilityTimeoutMs: 30_000,
          workerId: name,
        });
        if (claimed === undefined) return expect.unreachable('a run that failed is due again');
        const ctx = ctxOf({ role: 'worker', actor: userActor({ id: 'worker-1' }) });
        const execution = await inTurn(claimed.attempt > 1, () =>
          executeJob({ driver, claimed, handle, ctx, clock: queueClock }),
        );
        if (execution.outcome === 'completed') return;
        expect(execution.outcome).toBe('retried');
        refused.push(String(execution.error));
        queueClock.advance(2_000);
      }
    };
    const pair = ['pl.one', 'pl.two'].map(
      (name) => partitions({ name, clock, retry }) as AnyJobHandle,
    );
    const [described] = partitionedEntities();
    if (described === undefined) return expect.unreachable('pl_events is declared above');
    await maintainPartitions(client, described, clock.now(), { from: monthStart(-2) });
    setDbClient(meetingAtTheDetach());
    try {
      await Promise.all(pair.map(untilCompleted));
    } finally {
      setDbClient(client);
    }
    expect(await children()).toEqual([
      suffix(monthStart(1)),
      suffix(monthStart(2)),
      suffix(monthStart(3)),
    ]);
    expect(refused).toEqual([expect.stringMatching(/pl_events_p\d{8}/)]);
  }, 60_000);
});
