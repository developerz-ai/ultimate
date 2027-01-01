// Ended API keys leave the table: a batch at a time, by when they ended, and never one that still
// works. On both built-in adapters, and refused by name on one of an app's own without the member.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { pgliteClient, raw } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { deleteEndedApiKeys } from './api-key-listing';
import { issueApiKey, revokeApiKey, verifyApiKey } from './api-keys';
import { type Auth, defineAuth } from './auth';
import { postgresAuthAdapter } from './builtin-adapter';
import { memoryAuthAdapter } from './memory-adapter';
import { AUTH_TABLES } from './tables';

const PGLITE_BOOT_MS = 30_000;
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const clock = frozenClock(NOW);
const client = pgliteClient();
const day = (days: number): Date => new Date(NOW + days * 86_400_000);

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const statement of entry.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
  }
}, PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

const ADAPTERS: readonly (readonly [string, () => Promise<AuthAdapter>])[] = [
  ['MemoryAuthAdapter', async () => memoryAuthAdapter(clock)],
  [
    'PostgresAuthAdapter on PGlite',
    async () => {
      await client.execute(raw('delete from x_api_keys'));
      return postgresAuthAdapter(client, clock);
    },
  ],
];

/** What a refused call says, code first; `null` when it was not refused. */
const refusal = (call: Promise<unknown>): Promise<string | null> =>
  call.then(
    () => null,
    (error: unknown) =>
      `${String(Reflect.get(Object(error), 'code'))}: ${String(Reflect.get(Object(error), 'message'))}`,
  );

interface Ending {
  readonly revoked?: Date;
  readonly expires?: Date;
}

/** One key, ended as said, and the plaintext that used to open it. */
const issued = async ({ adapter }: Auth, { revoked, expires }: Ending = {}) => {
  const key = issueApiKey({
    env: 'prod',
    scopes: ['a:read'],
    clock: frozenClock(day(-400).getTime()),
    ...(expires === undefined ? {} : { expiresAt: expires }),
  });
  await adapter.putApiKey(key.record);
  if (revoked !== undefined) await adapter.revokeApiKey(key.record.id, revoked);
  return { id: key.record.id, plaintext: key.plaintext };
};

describe.each(ADAPTERS)('deleteEndedApiKeys on %s', (_name, make) => {
  const serve = async (): Promise<Auth> => defineAuth({ adapter: await make(), clock });

  test('takes the keys that ended before the instant, by either end, and no other', async () => {
    const auth = await serve();
    const keys = {
      live: await issued(auth),
      later: await issued(auth, { expires: day(30) }),
      revokedOld: await issued(auth, { revoked: day(-60) }),
      expiredOld: await issued(auth, { expires: day(-60) }),
      // Ended by its expiry; revoking it afterwards did not make it live in between.
      both: await issued(auth, { expires: day(-60), revoked: day(-1) }),
      revokedNew: await issued(auth, { revoked: day(-2) }),
      atTheInstant: await issued(auth, { revoked: day(-30) }),
    };
    expect(await deleteEndedApiKeys(auth, { before: day(-30) })).toBe(3);
    const left: string[] = [];
    for (const [name, key] of Object.entries(keys)) {
      if ((await auth.adapter.findApiKeyById(key.id)) !== null) left.push(name);
    }
    expect(left).toEqual(['live', 'later', 'revokedNew', 'atTheInstant']);
    expect(await deleteEndedApiKeys(auth, { before: day(-30) })).toBe(0);
    // Refused in the words a revoked key is, so nobody learns which it was.
    const gone = await refusal(verifyApiKey(auth.adapter, keys.revokedOld.plaintext, clock));
    const ended = await refusal(verifyApiKey(auth.adapter, keys.revokedNew.plaintext, clock));
    expect(gone).toStartWith('X_API_KEY_INVALID: ');
    expect(gone).toBe(ended);
    expect(await revokeApiKey(auth.adapter, keys.revokedOld.id, clock)).toBe(false);
  });

  test('an instant ahead of the clock takes no key that still works', async () => {
    const auth = await serve();
    const live = await issued(auth, { expires: day(1) });
    await issued(auth, { revoked: day(-1) });
    expect(await deleteEndedApiKeys(auth, { before: day(365) })).toBe(1);
    expect((await auth.adapter.findApiKeyById(live.id))?.id).toBe(live.id);
  });

  test('at most `limit` a call, and a full answer says there may be more', async () => {
    const auth = await serve();
    for (let key = 0; key < 5; key += 1) await issued(auth, { revoked: day(-60) });
    const passes: number[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      passes.push(await deleteEndedApiKeys(auth, { before: day(-30), limit: 2 }));
    }
    expect(passes).toEqual([2, 2, 1]);
  });

  test('a limit or an instant that is no number is refused, and nothing goes', async () => {
    const auth = await serve();
    const { id } = await issued(auth, { revoked: day(-60) });
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(await refusal(deleteEndedApiKeys(auth, { before: day(-30), limit }))).toContain(
        'deleteEndedApiKeys.limit',
      );
    }
    const never = deleteEndedApiKeys(auth, { before: new Date('soon') });
    expect(await refusal(never)).toContain('deleteEndedApiKeys.before');
    expect(await auth.adapter.findApiKeyById(id)).not.toBeNull();
  });
});

test('an adapter written before the member is refused by name', async () => {
  const adapter: AuthAdapter = Object.assign(memoryAuthAdapter(clock), {
    deleteEndedApiKeys: undefined,
  });
  const refused = await refusal(
    deleteEndedApiKeys(defineAuth({ adapter, clock }), { before: day(-30) }),
  );
  expect(refused).toStartWith('X_NOT_IMPLEMENTED');
  expect(refused).toContain('deleteEndedApiKeys');
});
