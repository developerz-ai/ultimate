// `holdKey` and `holdKeys` over a real server: the lock taken in the caller's transaction lives to
// its root COMMIT (a second session waits until then), and a `lockKey` nested beside it still rolls
// back a caught throw's writes, because that one keeps its savepoint. What is sent:
// `hold-key.test.ts`. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  generateMigration,
  outsideTransaction,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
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

  /**
   * Until the server reports `count` backends of this database parked on an advisory lock — the
   * database fact, polled one round trip at a time. The budget is an escape so a lock nobody
   * waits on fails by name; it is never the verdict.
   */
  const parkedOnLock = async (count: number): Promise<number> => {
    const deadline = performance.now() + 5_000;
    let parked = 0;
    while (performance.now() < deadline) {
      const rows = await client.query<{ n: number }>(
        raw(`select count(*)::int as n from pg_stat_activity
              where wait_event_type = 'Lock' and wait_event = 'advisory'
                and datname = current_database()`),
      );
      parked = rows[0]?.n ?? 0;
      if (parked >= count) return parked;
    }
    return parked;
  };

  /** `hold` in a root transaction; each contender a second session's `lockKey` on one key. */
  const contended = async (
    hold: () => Promise<void>,
    keys: readonly string[],
  ): Promise<readonly string[]> => {
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const order: string[] = [];
    const holder = inOrg(() =>
      withTransaction(async () => {
        await hold();
        held.resolve();
        await release.promise;
        order.push('commit');
      }),
    );
    try {
      await held.promise;
      const waiters = keys.map((key) =>
        inOrg(() =>
          db().ledgers.lockKey(key, () => {
            order.push(key);
          }),
        ),
      );
      expect(await parkedOnLock(keys.length)).toBe(keys.length);
      expect(order).toEqual([]);
      release.resolve();
      await Promise.all([holder, ...waiters]);
    } finally {
      release.resolve();
      await holder.catch(() => undefined);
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

  test('taken inside a savepoint that rolls back, the key goes with it', async () => {
    await inOrg(() =>
      withTransaction(async () => {
        const caught = await withTransaction(async () => {
          await db().ledgers.holdKey('undone');
          throw CALLBACK_FAILED;
        }).catch((error: unknown) => error);
        expect(caught).toBe(CALLBACK_FAILED);
        // The root is still open, and another session takes the key at once.
        const other = await outsideTransaction(() =>
          inOrg(() => db().ledgers.lockKey('undone', () => 'free')),
        );
        expect(other).toBe('free');
      }),
    );
  });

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
