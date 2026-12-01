// `holdKey` and `holdKeys` over a real server: the lock taken in the caller's transaction lives to
// its root COMMIT (a second session waits until then), and a `lockKey` nested beside it still rolls
// back a caught throw's writes, because that one keeps its savepoint. What is sent:
// `hold-key.test.ts`. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  db as ambient,
  generateMigration,
  outsideTransaction,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  sql,
  statementsOf,
  withTransaction,
} from '@ultimat3/db';
import { text, uuid } from './columns';
import { database } from './database';
import { entity } from './entity';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const adminUrl = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof adminUrl === 'string' && adminUrl.length > 0;

const ledgers = entity('hold_key_live_ledgers', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), label: text({ max: 10 }) },
});
const ORG = '00000000-0000-7000-8000-00000000000a';
const ID = '00000000-0000-7000-8000-000000000001';
const inOrg = <T>(work: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'u', orgId: ORG }) }), work);

// A foreign failure handed to the subject: test input, never its verdict.
const CALLBACK_FAILED = new Error('the callback failed');

afterAll(() => {
  clearRegistry();
});

describe.skipIf(!hasPostgres)('live · postgres · holdKey', () => {
  let client: PostgresClient;
  const db = () => database({ ledgers }, { driver: postgresDriver() });

  beforeAll(async () => {
    client = postgresClient({ url: adminUrl as string });
    setDbClient(client);
    await client.execute(raw('drop table if exists hold_key_live_ledgers cascade'));
    const { up } = generateMigration({ entities: [ledgers.$describe()], name: 'hold key live' });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  });

  afterAll(async () => {
    await client.execute(raw('drop table if exists hold_key_live_ledgers cascade'));
    setDbClient(undefined);
    await client.close();
  });

  /** The backend this transaction runs on: the one a contender's wait names as its blocker. */
  const backendPid = async (): Promise<number> => {
    const [row] = await ambient().query<{ pid: number }>(raw('select pg_backend_pid() as pid'));
    return row?.pid ?? Number.NaN;
  };

  /**
   * Until the server reports `count` backends blocked by `holder` — the database fact, polled one
   * round trip at a time, and only this holder's contenders, so another suite's advisory waiter
   * cannot count. The budget is an escape so a lock nobody waits on fails by name, never the
   * verdict.
   */
  const blockedBy = async (
    holder: number,
    count: number,
    stop: AbortSignal = new AbortController().signal,
  ): Promise<number> => {
    const deadline = performance.now() + 5_000;
    let blocked = 0;
    while (performance.now() < deadline && !stop.aborted) {
      const rows = await client.query<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity
            where ${holder}::int = any(pg_blocking_pids(pid))`,
      );
      blocked = rows[0]?.n ?? 0;
      if (blocked >= count) return blocked;
    }
    return blocked;
  };

  /** `hold` in a root transaction; each contender a second session's `lockKey` on one key. */
  const contended = async (
    hold: () => Promise<void>,
    keys: readonly string[],
  ): Promise<readonly string[]> => {
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<number>();
    const order: string[] = [];
    const holder = inOrg(() =>
      withTransaction(async () => {
        await hold();
        held.resolve(await backendPid());
        await release.promise;
        order.push('commit');
      }),
    );
    let waiters: Promise<void>[] = [];
    // Stops the poller when a contender wins the race, so it never queries during teardown.
    const polling = new AbortController();
    let poller: Promise<number> = Promise.resolve(0);
    try {
      // A holder that fails before it holds ends the wait with its own error.
      const pid = await Promise.race([held.promise, holder.then(() => Number.NaN)]);
      waiters = keys.map((key) =>
        inOrg(() =>
          db().ledgers.lockKey(key, () => {
            order.push(key);
          }),
        ),
      );
      // A contender that fails, or finishes unblocked, ends the wait at once: -1 is never a count.
      poller = blockedBy(pid, keys.length, polling.signal);
      const blocked = await Promise.race([
        poller,
        ...waiters.map((waiter) => waiter.then(() => -1)),
      ]);
      expect(blocked).toBe(keys.length);
      expect(order).toEqual([]);
      release.resolve();
      await Promise.all([holder, ...waiters]);
    } finally {
      polling.abort();
      release.resolve();
      // Every session and query this test started is drained, whatever failed first.
      await Promise.allSettled([poller, holder, ...waiters]);
    }
    return order;
  };

  test('holdKey is held to the root COMMIT: a second session waits for it', async () => {
    const order = await contended(() => db().ledgers.holdKey('solo'), ['solo']);
    expect(order).toEqual(['commit', 'solo']);
  });

  test('holdKeys holds every key to the root COMMIT: a session on either one waits', async () => {
    const order = await contended(
      () => db().ledgers.holdKeys(['acct:2', 'acct:1']),
      ['acct:1', 'acct:2'],
    );
    expect(order[0]).toBe('commit');
    expect([...order.slice(1)].sort()).toEqual(['acct:1', 'acct:2']);
  });

  // Longer than both waits inside (5 s each), so a key the rollback kept fails on its own message.
  const SAVEPOINT_TEST_MS = 15_000;

  test(
    'taken in a savepoint: held while it runs, released by its rollback, root open',
    async () => {
      let other: Promise<string> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const polling = new AbortController();
      let poller: Promise<number> = Promise.resolve(0);
      try {
        await inOrg(() =>
          withTransaction(async () => {
            const caught = await withTransaction(async () => {
              await db().ledgers.holdKey('undone');
              const pid = await backendPid();
              const contender = outsideTransaction(() =>
                inOrg(() => db().ledgers.lockKey('undone', () => 'free')),
              );
              // Handled from the start: a contender that fails ends the wait with its own error.
              other = contender;
              poller = blockedBy(pid, 1, polling.signal);
              // Another session is blocked on the key while the savepoint holds it.
              const blocked = await Promise.race([poller, contender.then(() => -1)]);
              expect(blocked).toBe(1);
              throw CALLBACK_FAILED;
            }).catch((error: unknown) => error);
            expect(caught).toBe(CALLBACK_FAILED);
            // The root is still open, and the blocked session now has the key — within a bound,
            // so a key the rollback kept fails here instead of hanging on a root that holds it.
            const bound = new Promise<string>((resolve) => {
              // real-clock: a session parked on a lock this root still holds has no event to wait on.
              timer = setTimeout(() => resolve('still blocked after the rollback'), 5_000);
            });
            expect(await Promise.race([other ?? bound, bound])).toBe('free');
          }),
        );
      } finally {
        clearTimeout(timer);
        polling.abort();
        // Drained once the root has ended, whatever it held.
        await Promise.allSettled([poller, other ?? Promise.resolve('')]);
      }
    },
    SAVEPOINT_TEST_MS,
  );

  test("a nested lockKey still rolls back a caught throw's writes; the root commits the rest", async () => {
    await inOrg(() =>
      withTransaction(async () => {
        await db().ledgers.holdKey('k');
        const caught = await db()
          .ledgers.lockKey('k', async () => {
            await db().ledgers.insert({ id: ID, orgId: ORG, label: 'undone' });
            throw CALLBACK_FAILED;
          })
          .catch((error: unknown) => error);
        expect(caught).toBe(CALLBACK_FAILED);
        await db().ledgers.insert({
          id: '00000000-0000-7000-8000-000000000002',
          orgId: ORG,
          label: 'kept',
        });
      }),
    );
    const labels = await inOrg(async () => (await db().ledgers.all()).map((row) => row.label));
    expect(labels).toEqual(['kept']);
  });

  test('outside a transaction it is refused, and nothing is held', async () => {
    const refused = await inOrg(() => db().ledgers.holdKey('free')).catch(
      (error: unknown) => error,
    );
    expect((refused as { code?: string }).code).toBe('X_LOCK_HOLD_OUTSIDE_TX');
    expect(await inOrg(() => db().ledgers.lockKey('free', () => 'free'))).toBe('free');
  });
});
