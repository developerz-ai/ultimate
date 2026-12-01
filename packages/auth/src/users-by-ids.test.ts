// `findUsersByIds` on both shipped adapters: one statement for a page of people on Postgres (counted
// on PGlite), none for an empty or over-long list, and one answer from both — first-appearance
// order, unknown ids absent, a repeated id once, `X_AUTH_USER_IDS_TOO_MANY` past the bound — and
// the fallback for an adapter without the member: one bounded read per distinct id.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import { type DbClient, pgliteClient, raw } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { postgresAuthAdapter } from './builtin-adapter';
import { memoryAuthAdapter } from './memory-adapter';
import { AUTH_TABLES } from './tables';
import { findUsersByIds, MAX_USERS_BY_IDS } from './users-by-ids';

const PGLITE_BOOT_MS = 30_000;
const NOW = new Date('2026-11-30T09:00:00.000Z');
const client = pgliteClient();
let statements = 0;

/** The PGlite client, counting every statement the adapter sends through it. */
const counted: DbClient = {
  query: (fragment) => {
    statements += 1;
    return client.query(fragment);
  },
  one: (fragment) => {
    statements += 1;
    return client.one(fragment);
  },
  execute: (fragment) => {
    statements += 1;
    return client.execute(fragment);
  },
};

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

/** `count` users created through `adapter`, their ids in creation order, and the count reset. */
const seeded = async (adapter: AuthAdapter, count: number): Promise<readonly string[]> => {
  const ids = Array.from({ length: count }, () => crypto.randomUUID());
  for (const id of ids) {
    await adapter.createUser({
      id,
      email: `${id}@example.com`,
      passwordHash: null,
      orgId: null,
      roles: [],
      createdAt: NOW,
    });
  }
  statements = 0;
  return ids;
};

const refusalCode = async (attempt: () => Promise<unknown>): Promise<string> => {
  try {
    await attempt();
  } catch (error) {
    return isUltimateError(error) ? error.code : 'not-an-UltimateError';
  }
  return 'did-not-throw';
};

/**
 * An adapter written before the member: `findUsersByIds` reads it one `findUserById` at a time.
 * A proxy, not `Object.create`: the memory adapter's `#users` is not reachable through a prototype.
 */
const withoutMember = (base: AuthAdapter): AuthAdapter =>
  new Proxy(base, {
    get: (target, key) => {
      if (key === 'findUsersByIds') return undefined;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

const ADAPTERS: readonly (readonly [string, () => AuthAdapter])[] = [
  ['postgres', () => postgresAuthAdapter(counted, frozenClock(NOW.getTime()))],
  ['memory', () => memoryAuthAdapter(frozenClock(NOW.getTime()))],
  ['an adapter without it', () => withoutMember(memoryAuthAdapter(frozenClock(NOW.getTime())))],
];

describe('findUsersByIds on PostgresAuthAdapter', () => {
  test('50 ids are one statement', async () => {
    const adapter = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    const ids = await seeded(adapter, 50);
    const users = await findUsersByIds(adapter, ids);
    expect(users.map((user) => user.id)).toEqual([...ids]);
    expect(statements).toBe(1);
  });

  test('an empty list and an over-long one send no statement', async () => {
    const adapter = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    statements = 0;
    expect(await findUsersByIds(adapter, [])).toEqual([]);
    const tooMany = Array.from({ length: MAX_USERS_BY_IDS + 1 }, () => crypto.randomUUID());
    expect(await refusalCode(() => findUsersByIds(adapter, tooMany))).toBe(
      'X_AUTH_USER_IDS_TOO_MANY',
    );
    expect(statements).toBe(0);
  });

  test('an id that is not a uuid is absent, never a failed cast for the rest of the batch', async () => {
    const adapter = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    const [stored = ''] = await seeded(adapter, 1);
    const users = await findUsersByIds(adapter, ['missing', stored, '']);
    expect(users.map((user) => user.id)).toEqual([stored]);
    expect(statements).toBe(1);
    statements = 0;
    expect(await findUsersByIds(adapter, ['missing'])).toEqual([]);
    expect(statements).toBe(0);
  });

  test('every spelling Postgres reads finds the row findUserById finds, and answers once', async () => {
    const adapter = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    const [stored = ''] = await seeded(adapter, 1);
    const bare = stored.replaceAll('-', '');
    const spellings = [
      stored.toUpperCase(),
      bare,
      `{${stored}}`,
      bare.replace(/(.{4})/g, '$1-').slice(0, -1),
    ];
    for (const spelling of spellings) {
      expect((await adapter.findUserById(spelling))?.id).toBe(stored);
      expect((await findUsersByIds(adapter, [spelling])).map((user) => user.id)).toEqual([stored]);
    }
    const users = await findUsersByIds(adapter, [...spellings, stored]);
    expect(users.map((user) => user.id)).toEqual([stored]);
  });

  test('a string the uuid type refuses is absent, braces included', async () => {
    const adapter = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    const [stored = ''] = await seeded(adapter, 1);
    const refused = [
      `{${stored}`,
      `${stored}}`,
      `${stored}0`,
      `-${stored}`,
      ` ${stored}`,
      'g'.repeat(32),
    ];
    statements = 0;
    expect(await findUsersByIds(adapter, refused)).toEqual([]);
    expect(statements).toBe(0);
  });
});

describe('findUsersByIds on an adapter without the member', () => {
  test('two spellings of one stored id that findUserById both reads answer once', async () => {
    const postgres = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    const [stored = '', other = ''] = await seeded(postgres, 2);
    const legacy = { findUserById: (id: string) => postgres.findUserById(id) };
    const users = await findUsersByIds(legacy, [stored, other, stored.toUpperCase()]);
    expect(users.map((user) => user.id)).toEqual([stored, other]);
  });

  test('a non-uuid id in the batch is absent over Postgres findUserById, as in the native batch', async () => {
    const postgres = postgresAuthAdapter(counted, frozenClock(NOW.getTime()));
    const [stored = ''] = await seeded(postgres, 1);
    const legacy = { findUserById: (id: string) => postgres.findUserById(id) };
    const users = await findUsersByIds(legacy, [stored, 'missing']);
    expect(users.map((user) => user.id)).toEqual([stored]);
    expect(statements).toBe(1);
  });

  test('one findUserById per distinct id, never more than 8 in flight', async () => {
    const base = memoryAuthAdapter(frozenClock(NOW.getTime()));
    const ids = await seeded(base, 12);
    const reads: string[] = [];
    let inFlight = 0;
    let widest = 0;
    const releases: (() => void)[] = [];
    const legacy = {
      findUserById: async (id: string) => {
        reads.push(id);
        inFlight += 1;
        widest = Math.max(widest, inFlight);
        await new Promise<void>((resolve) => releases.push(resolve));
        inFlight -= 1;
        return base.findUserById(id);
      },
    };
    const pending = findUsersByIds(legacy, [...ids, ...ids.slice(0, 3)]);
    // Release one deferred read per turn until every distinct id has been read.
    while (reads.length < ids.length || releases.length > 0) {
      await Promise.resolve();
      releases.shift()?.();
    }
    const users = await pending;
    expect(widest).toBe(8);
    expect([...reads].sort()).toEqual([...ids].sort());
    expect(users.map((user) => user.id)).toEqual([...ids]);
  });
});

describe.each(ADAPTERS)('findUsersByIds on %s', (_name, build) => {
  test('first-appearance order; an unknown id is absent and a repeat answers once', async () => {
    const adapter = build();
    const [a = '', b = '', c = ''] = await seeded(adapter, 3);
    const unknown = crypto.randomUUID();
    const users = await findUsersByIds(adapter, [c, unknown, a, c, b, a]);
    expect(users.map((user) => user.id)).toEqual([c, a, b]);
    expect(users[0]?.email).toBe(`${c}@example.com`);
    expect(await findUsersByIds(adapter, [unknown])).toEqual([]);
  });

  test('exactly the maximum is read; one past it is X_AUTH_USER_IDS_TOO_MANY, repeats counted', async () => {
    const adapter = build();
    const [id = ''] = await seeded(adapter, 1);
    const atMax = Array.from({ length: MAX_USERS_BY_IDS }, () => id);
    expect((await findUsersByIds(adapter, atMax)).map((user) => user.id)).toEqual([id]);
    expect(await refusalCode(() => findUsersByIds(adapter, [...atMax, id]))).toBe(
      'X_AUTH_USER_IDS_TOO_MANY',
    );
  });

  test('1000 distinct ids are all read: a stored one at the very end is found', async () => {
    const adapter = build();
    const [last = ''] = await seeded(adapter, 1);
    const others = Array.from({ length: MAX_USERS_BY_IDS - 1 }, () => crypto.randomUUID());
    const users = await findUsersByIds(adapter, [...others, last]);
    expect(users.map((user) => user.id)).toEqual([last]);
  });
});
