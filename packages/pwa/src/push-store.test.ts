// Both subscription stores answer one question one way: keyed by endpoint and held by one actor (a
// save by anyone else is refused, never a hand-over), listed per actor in code-point order, and a
// remove scoped to an owner or to the keys a message was sent to. The shared cases are
// `pushSubscriptionStoreConformance` (`@ultimat3/testing/conformance`), memory and live Postgres.

import { describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { isUltimateError } from '@ultimat3/core';
import type { PushSubscriptionRecord } from './push';
import { SQL_PUSH_SUBSCRIPTIONS_SESSION, SQL_PUSH_SUBSCRIPTIONS_TABLE } from './push-schema';
import type { PushSubscriptionStore } from './push-store';
import { memoryPushSubscriptionStore } from './push-store';
import { postgresPushSubscriptionStore } from './push-store-pg';

const AT = new Date('2026-10-08T12:00:00.000Z');

const record = (endpoint: string, actorId: string, locale = 'en'): PushSubscriptionRecord => ({
  endpoint,
  keys: { p256dh: `p-${endpoint}`, auth: `a-${endpoint}` },
  locale,
  timeZone: 'Europe/Berlin',
  actorId,
  createdAt: AT.getTime(),
  expirationTime: null,
});

/** Both built-in stores implement the optional `removeExact`; a test that needs it says so. */
const exactOf = (store: PushSubscriptionStore) =>
  store.removeExact?.bind(store) ?? expect.unreachable('a built-in store implements removeExact');

const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'stored',
    (error: unknown) => (isUltimateError(error) ? error.code : 'not an UltimateError'),
  );

describe('unit · memory push subscription store', () => {
  test('a save naming an endpoint another actor holds is refused, and the holder keeps it', async () => {
    const store = memoryPushSubscriptionStore();
    await store.save(record('https://p/b', 'ana'));
    await store.save(record('https://p/a', 'ana'));
    expect(await codeOf(store.save(record('https://p/b', 'ben', 'de')))).toBe(
      'X_PWA_PUSH_ENDPOINT_HELD',
    );
    expect((await store.listFor('ana')).map((row) => row.endpoint)).toEqual([
      'https://p/a',
      'https://p/b',
    ]);
    expect(await store.listFor('ben')).toEqual([]);
  });

  test('an owner-scoped remove leaves another actor’s device; removeExact only the row as read', async () => {
    const store = memoryPushSubscriptionStore();
    const read = record('https://p/a', 'ana');
    await store.save(read);
    expect(await store.remove('https://p/a', 'ben')).toBe(false);
    expect(await exactOf(store)({ ...read, keys: { p256dh: 'p-old', auth: 'a-old' } })).toBe(false);
    expect(await exactOf(store)({ ...read, actorId: 'ben' })).toBe(false);
    expect(await store.listFor('ana')).toHaveLength(1);
    expect(await exactOf(store)(read)).toBe(true);
    expect(await store.remove('https://p/a')).toBe(false);
  });
});

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
}

const recording = (rows: readonly unknown[], calls: Call[]): PgExecutor => ({
  query: <R>(sql: string, params: readonly unknown[]): Promise<readonly R[]> => {
    calls.push({ sql, params });
    return Promise.resolve(rows as readonly R[]);
  },
});

describe('unit · postgres push subscription store', () => {
  test('the table is keyed by endpoint and indexed by actor', () => {
    expect(SQL_PUSH_SUBSCRIPTIONS_TABLE).toContain(
      'create table if not exists x_push_subscriptions',
    );
    expect(SQL_PUSH_SUBSCRIPTIONS_TABLE).toMatch(/endpoint\s+text\s+primary key/);
    expect(SQL_PUSH_SUBSCRIPTIONS_TABLE).toContain('on x_push_subscriptions (actor_id)');
  });

  test('save is an upsert on endpoint that updates only the holder’s row, never created_at', async () => {
    const calls: Call[] = [];
    await postgresPushSubscriptionStore({
      executor: recording([{ endpoint: 'https://p/a' }], calls),
    }).save(record('https://p/a', 'ana'));
    const [call] = calls;
    expect(call?.sql).toContain('on conflict (endpoint) do update set');
    expect(call?.sql).toContain('where x_push_subscriptions.actor_id = excluded.actor_id');
    expect(call?.sql).not.toContain('actor_id = excluded.actor_id,');
    expect(call?.sql).not.toContain('created_at = excluded');
    expect(call?.params).toEqual([
      'https://p/a',
      'ana',
      'p-https://p/a',
      'a-https://p/a',
      'en',
      'Europe/Berlin',
      null,
      AT,
      null,
    ]);
  });

  test('the session column is added to a table stored before it, and saved and moved with the row', async () => {
    expect(SQL_PUSH_SUBSCRIPTIONS_SESSION).toContain(
      'alter table x_push_subscriptions add column if not exists session_id text',
    );
    const calls: Call[] = [];
    const store = postgresPushSubscriptionStore({
      executor: recording([{ endpoint: 'https://p/a' }], calls),
    });
    await store.save({ ...record('https://p/a', 'ana'), sessionId: 's1' });
    expect(calls[0]?.sql).toContain('session_id = excluded.session_id');
    expect(calls[0]?.params.at(-1)).toBe('s1');
    expect(await store.removeForSession?.({ actorId: 'ana', sessionId: 's1' })).toBe(1);
    expect(await store.removeForSession?.({ actorId: 'ana', keepSessionId: null })).toBe(1);
    expect(await store.moveSession?.('ana', 's1', 's2')).toBe(1);
    expect(calls.slice(1).map((call) => call.params)).toEqual([
      ['ana', 's1', null],
      ['ana', null, null],
      ['ana', 's1', 's2'],
    ]);
    expect(calls[1]?.sql).toContain('session_id is null');
    expect(calls[3]?.sql).toContain('set session_id = $3');
  });

  test('a save the conflict clause wrote nothing for is X_PWA_PUSH_ENDPOINT_HELD', async () => {
    const store = postgresPushSubscriptionStore({ executor: recording([], []) });
    expect(await codeOf(store.save(record('https://p/a', 'ben')))).toBe('X_PWA_PUSH_ENDPOINT_HELD');
  });

  test('listFor reads one actor in code-point order and maps every column back', async () => {
    const calls: Call[] = [];
    const store = postgresPushSubscriptionStore({
      executor: recording(
        [
          {
            endpoint: 'https://p/a',
            actor_id: 'ana',
            p256dh: 'p',
            auth: 'a',
            locale: 'de',
            time_zone: 'Europe/Berlin',
            expiration_time: '1791460800000',
            created_at: AT.toISOString(),
          },
        ],
        calls,
      ),
    });
    expect(await store.listFor('ana')).toEqual([
      {
        endpoint: 'https://p/a',
        keys: { p256dh: 'p', auth: 'a' },
        locale: 'de',
        timeZone: 'Europe/Berlin',
        actorId: 'ana',
        expirationTime: 1791460800000,
        createdAt: AT.getTime(),
      },
    ]);
    expect(calls[0]?.sql).toContain('where actor_id = $1 order by endpoint collate "C"');
  });

  test('remove binds the owner, or null for an unconditional delete; removeExact binds the row as read', async () => {
    const calls: Call[] = [];
    const store = postgresPushSubscriptionStore({
      executor: recording([{ endpoint: 'x' }], calls),
    });
    expect(await store.remove('https://p/a', 'ana')).toBe(true);
    expect(await store.remove('https://p/a')).toBe(true);
    expect(
      await exactOf(store)({
        endpoint: 'https://p/a',
        actorId: 'ana',
        keys: { p256dh: 'p', auth: 'a' },
        expirationTime: null,
      }),
    ).toBe(true);
    expect(calls.map((call) => call.params)).toEqual([
      ['https://p/a', 'ana'],
      ['https://p/a', null],
      ['https://p/a', 'ana', 'p', 'a', null],
    ]);
    expect(calls[0]?.sql).toContain('($2::text is null or actor_id = $2)');
    expect(calls[2]?.sql).toContain('actor_id = $2 and p256dh = $3 and auth = $4');
    expect(calls[2]?.sql).toContain('expiration_time is not distinct from $5');
  });
});
