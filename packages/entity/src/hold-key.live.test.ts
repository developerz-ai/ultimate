// `holdKey` and `holdKeys` over a real server: the lock taken in the caller's transaction lives to
// its root COMMIT (a second session waits until then), and a `lockKey` nested beside it still rolls
// back a caught throw's writes, because that one keeps its savepoint. What is sent:
// `hold-key.test.ts`. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  generateMigration,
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

  test('held to the root COMMIT: a second session waits for it, not for the call', async () => {
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const order: string[] = [];
    const holder = inOrg(() =>
      withTransaction(async () => {
        await db().ledgers.holdKeys(['acct:2', 'acct:1']);
        held.resolve();
        await release.promise;
        order.push('commit');
      }),
    );
    await held.promise;
    const waiter = inOrg(() =>
      db().ledgers.lockKey('acct:1', () => {
        order.push('second session');
      }),
    );
    // real-clock: "still parked" has no event; only Postgres's lock queue, given time, can show it.
    await Bun.sleep(50);
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([holder, waiter]);
    expect(order).toEqual(['commit', 'second session']);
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
