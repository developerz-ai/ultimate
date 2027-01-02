// `holdKey(key, { shared: true })`: what Postgres is sent, the type, and the memory driver's answer
// to every case of `hold-key-shared-fixture.ts`. The same cases on a real server:
// `hold-key-shared.live.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import { recordingClient, setDbClient, withTransaction } from '@ultimat3/db';
import { database, memoryDriver } from './database';
import { SHARED_ORG, sharedKeys, sharedKeyTests } from './hold-key-shared-fixture';
import { memoryLockWaiters } from './memory-lock';
import { memoryTransactor } from './memory-transactor';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';
import type { HoldOptions } from './repo';

afterAll(() => {
  clearRegistry();
});

const inOrg = <T>(work: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'u', orgId: SHARED_ORG }) }), work);

describe('unit · postgres · what a shared hold sends', () => {
  test('the exclusive statement but for the function: the same key, hashed the same', async () => {
    const client = recordingClient();
    setDbClient(client);
    try {
      const { things } = database({ things: sharedKeys }, { driver: postgresDriver() });
      await inOrg(() =>
        withTransaction(async () => {
          await things.holdKey('k');
          await things.holdKey('k', { shared: true });
          await things.holdKeys(['b', 'a', 'b']);
          await things.holdKeys(['b', 'a', 'b'], { shared: true });
          await things.holdKey('k', { shared: false });
        }),
      );
    } finally {
      setDbClient(undefined);
    }
    const locks = client.statements.filter(({ text }) => text.includes('advisory'));
    const [one, oneShared, all, allShared, off] = locks;
    expect(locks).toHaveLength(5);
    for (const [alone, beside] of [
      [one, oneShared],
      [all, allShared],
    ]) {
      expect(beside?.text).toBe(
        alone?.text.replace('pg_advisory_xact_lock(', 'pg_advisory_xact_lock_shared('),
      );
      expect(beside?.text).toContain('pg_advisory_xact_lock_shared(');
      expect(beside?.values).toEqual(alone?.values ?? []);
    }
    expect(off?.text).toBe(one?.text ?? '');
  });
});

describe('unit · memory · a shared hold', () => {
  const db = database({ things: sharedKeys }, { driver: memoryDriver() });
  sharedKeyTests({
    things: () => db.things,
    tx: (work) => memoryTransactor().run(work),
    parked: async (_key, count) => {
      // One event-loop turn settles every microtask the locks chain: who could run has run by then.
      await new Promise((resolve) => setImmediate(resolve));
      expect(memoryLockWaiters()).toBeGreaterThanOrEqual(count);
    },
  });
});

describe('unit · the typed handle', () => {
  test('shared is an option of a hold, and of no lock that runs a callback', () => {
    const { things } = database({ things: sharedKeys }, { driver: memoryDriver() });
    const options: HoldOptions = { orgId: SHARED_ORG, shared: true };
    const calls = [
      (): Promise<void> => things.holdKey('k', options),
      (): Promise<void> => things.holdKeys(['k'], { shared: true }),
      // @ts-expect-error a flag, never a mode spelled as a word
      (): Promise<void> => things.holdKey('k', { shared: 'yes' }),
      // @ts-expect-error a callback has its key alone: two of them at once would be no lock
      (): Promise<number> => things.lockKey('k', () => 1, { shared: true }),
      // @ts-expect-error the same for several keys
      (): Promise<number> => things.lockKeys(['k'], () => 1, { shared: true }),
    ];
    expect(calls).toHaveLength(5);
  });
});
