// Where the two statements of a second factor's swap run: always under one COMMIT, whatever transaction is
// open around the call. On PGlite, whose one session a second BEGIN would wait for without end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { pgliteClient, raw, sql, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { postgresAuthAdapter } from './builtin-adapter';
import { refusal, rollBack } from './live-database-fixture';
import { AUTH_TABLES } from './tables';

const PGLITE_BOOT_MS = 60_000;
const ADA = '00000000-0000-7000-8000-000000000c01';
const FIRST = { mfaSecret: 'x1.first', recoveryCodeHashes: ['a'] };
const client = pgliteClient();
const other = pgliteClient();
const pinned = postgresAuthAdapter(client);

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const one of entry.split(';')) if (one.trim() !== '') await client.execute(raw(one));
  }
  await other.execute(sql`select 1`);
}, PGLITE_BOOT_MS);
afterAll(async () => {
  await client.close();
  await other.close();
});
beforeEach(async () => {
  await client.execute(raw('delete from x_users'));
  await pinned.createUser({
    id: ADA,
    email: 'ada@example.com',
    passwordHash: null,
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
});

const stored = async () => (await pinned.findUserById(ADA))?.mfaSecret ?? null;
const swap = (on: AuthAdapter) => on.replaceSecondFactor?.(ADA, null, FIRST);

describe('the swap of a second factor', () => {
  test.each<[string, (tx: Parameters<typeof postgresAuthAdapter>[0]) => AuthAdapter]>([
    ['built over the transaction', (tx) => postgresAuthAdapter(tx)],
    ['pinned to the client it is open on', () => pinned],
  ])('is part of the open transaction, for an adapter %s', async (_name, adapterFor) => {
    const undone = withTransaction(
      async (tx) => {
        expect(await swap(adapterFor(tx))).toMatchObject(FIRST);
        throw rollBack();
      },
      { client },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    expect(await stored()).toBeNull();

    await withTransaction(async (tx) => await swap(adapterFor(tx)), { client });
    expect(await stored()).toBe('x1.first');
  });

  test('is one of its own beside a transaction of another database: that one takes nothing back', async () => {
    const undone = withTransaction(
      async () => {
        expect(await swap(pinned)).toMatchObject(FIRST);
        throw rollBack();
      },
      { client: other },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    expect(await stored()).toBe('x1.first');
  });
});
