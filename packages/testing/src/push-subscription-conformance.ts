// The `PushSubscriptionStore` contract of `@ultimat3/pwa` as shared examples:
// `behavesLike(pushSubscriptionStoreConformance, () => store)`. Keyed by endpoint, held by one actor
// (anyone else's save is `X_PWA_PUSH_ENDPOINT_HELD`), one code-point order, scoped removes. Every
// check mints its own endpoints and actors, so one shared table serves them all.

import { expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { PushSubscriptionRecord, PushSubscriptionStore } from '@ultimat3/pwa';
import type { SharedExamples } from './shared-examples';
import { sharedExamples } from './shared-examples';

export interface PushSubscriptionStoreCheck {
  readonly name: string;
  run(store: PushSubscriptionStore): Promise<void>;
}

const AT = Date.parse('2026-10-08T12:00:00.000Z');

const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'stored',
    (error: unknown) => (isUltimateError(error) ? error.code : 'not an UltimateError'),
  );

let minted = 0;
interface Scope {
  readonly ana: string;
  readonly ben: string;
  endpoint(path: string): string;
  record(
    path: string,
    actorId: string,
    overrides?: Partial<PushSubscriptionRecord>,
  ): PushSubscriptionRecord;
}

const scope = (): Scope => {
  minted += 1;
  const id = `${process.pid.toString(36)}-${minted.toString(36)}`;
  const endpoint = (path: string): string => `https://push.test/${id}/${path}`;
  return {
    ana: `ana-${id}`,
    ben: `ben-${id}`,
    endpoint,
    record: (path, actorId, overrides = {}) => ({
      endpoint: endpoint(path),
      keys: { p256dh: `p-${path}`, auth: `a-${path}` },
      locale: 'en',
      timeZone: 'Europe/Berlin',
      actorId,
      createdAt: AT,
      expirationTime: null,
      ...overrides,
    }),
  };
};

export const PUSH_SUBSCRIPTION_STORE_CHECKS: readonly PushSubscriptionStoreCheck[] = [
  {
    name: 'an endpoint another actor holds is refused with X_PWA_PUSH_ENDPOINT_HELD, and the holder keeps it',
    async run(store) {
      const s = scope();
      await store.save(s.record('b', s.ana));
      await store.save(s.record('a', s.ana));
      const taken = s.record('b', s.ben, {
        locale: 'de',
        keys: { p256dh: 'p-ben', auth: 'a-ben' },
      });
      expect(await codeOf(store.save(taken))).toBe('X_PWA_PUSH_ENDPOINT_HELD');
      expect(await store.listFor(s.ben)).toEqual([]);
      expect(await store.listFor(s.ana)).toEqual([s.record('a', s.ana), s.record('b', s.ana)]);
    },
  },
  {
    name: 'the holder re-saving its endpoint updates keys, locale and zone, first createdAt kept',
    async run(store) {
      const s = scope();
      await store.save(s.record('a', s.ana));
      const renewed = {
        locale: 'de',
        timeZone: 'America/New_York',
        keys: { p256dh: 'p-new', auth: 'a-new' },
      };
      await store.save(s.record('a', s.ana, { ...renewed, createdAt: AT + 5 }));
      expect(await store.listFor(s.ana)).toEqual([s.record('a', s.ana, renewed)]);
    },
  },
  {
    name: 'once the holder’s row is removed, another actor may save the endpoint',
    async run(store) {
      const s = scope();
      await store.save(s.record('a', s.ana));
      expect(await store.remove(s.endpoint('a'), s.ana)).toBe(true);
      await store.save(s.record('a', s.ben));
      expect(await store.listFor(s.ana)).toEqual([]);
      expect(await store.listFor(s.ben)).toEqual([s.record('a', s.ben)]);
    },
  },
  {
    name: 'one order, the endpoint by code point',
    async run(store) {
      const s = scope();
      for (const path of ['b', 'B', 'a', 'é']) await store.save(s.record(path, s.ana));
      const listed = (await store.listFor(s.ana)).map((row) => row.endpoint.slice(-1));
      expect(listed).toEqual(['B', 'a', 'b', 'é']);
    },
  },
  {
    name: 'an expiration time round-trips as epoch milliseconds',
    async run(store) {
      const s = scope();
      await store.save(s.record('a', s.ana, { expirationTime: AT + 86_400_000 }));
      expect(await store.listFor(s.ana)).toEqual([
        s.record('a', s.ana, { expirationTime: AT + 86_400_000 }),
      ]);
    },
  },
  {
    // `actorId` is `string`, so only untyped code gets here — and the memory store used to accept
    // what the Postgres column refuses. One refusal, one code, nothing written.
    name: 'a subscription with no actor is refused with X_PWA_PUSH_SUBSCRIPTION_INVALID, nothing stored',
    async run(store) {
      const s = scope();
      for (const actorId of [null, '']) {
        const anonymous = s.record('a', actorId as unknown as string);
        expect(await codeOf(store.save(anonymous))).toBe('X_PWA_PUSH_SUBSCRIPTION_INVALID');
      }
      expect(await store.remove(s.endpoint('a'))).toBe(false);
    },
  },
  {
    name: 'an owner-scoped remove leaves another actor’s device; an unscoped one is the 410',
    async run(store) {
      const s = scope();
      await store.save(s.record('a', s.ana));
      expect(await store.remove(s.endpoint('a'), s.ben)).toBe(false);
      expect(await store.listFor(s.ana)).toHaveLength(1);
      expect(await store.remove(s.endpoint('a'))).toBe(true);
      expect(await store.remove(s.endpoint('a'))).toBe(false);
      expect(await store.listFor(s.ana)).toEqual([]);
    },
  },
  {
    name: 'removeExact deletes only the row as read: either key, the holder or the expiry changed spares it',
    async run(store) {
      if (store.removeExact === undefined) return; // optional: the sender falls back to remove()
      const s = scope();
      const read = s.record('a', s.ana, { expirationTime: AT + 1000 });
      await store.save(read);
      const changed = [
        { ...read, keys: { ...read.keys, p256dh: 'p-other' } },
        { ...read, keys: { ...read.keys, auth: 'a-other' } },
        { ...read, actorId: s.ben },
        { ...read, expirationTime: AT + 2000 },
        { ...read, expirationTime: null },
      ];
      for (const stale of changed) expect(await store.removeExact(stale)).toBe(false);
      expect(await store.listFor(s.ana)).toEqual([read]);
      expect(await store.removeExact(read)).toBe(true);
      expect(await store.listFor(s.ana)).toEqual([]);
    },
  },
  {
    name: 'removeForSession takes the ended session’s devices and the holder’s sessionless rows, nobody else’s',
    async run(store) {
      if (store.removeForSession === undefined) return; // optional: the listener lists and removes
      const s = scope();
      await store.save(s.record('a', s.ana, { sessionId: 's1' }));
      await store.save(s.record('b', s.ana, { sessionId: 's2' }));
      await store.save(s.record('c', s.ana));
      await store.save(s.record('d', s.ben, { sessionId: 's1' }));
      expect(await store.removeForSession({ actorId: s.ana, sessionId: 's1' })).toBe(2);
      expect(await store.listFor(s.ana)).toEqual([s.record('b', s.ana, { sessionId: 's2' })]);
      await store.save(s.record('e', s.ana, { sessionId: 's3' }));
      await store.save(s.record('f', s.ana));
      expect(await store.removeForSession({ actorId: s.ana, keepSessionId: 's3' })).toBe(2);
      expect(await store.listFor(s.ana)).toEqual([s.record('e', s.ana, { sessionId: 's3' })]);
      await store.save(s.record('g', s.ana));
      expect(await store.removeForSession({ actorId: s.ana, keepSessionId: null })).toBe(2);
      expect(await store.listFor(s.ana)).toEqual([]);
      expect(await store.listFor(s.ben)).toEqual([s.record('d', s.ben, { sessionId: 's1' })]);
    },
  },
  {
    name: 'moveSession moves one holder’s devices to the new session id, and a re-save takes the saver’s',
    async run(store) {
      if (store.moveSession === undefined) return; // optional: the listener re-saves each row
      const s = scope();
      await store.save(s.record('a', s.ana, { sessionId: 's1' }));
      await store.save(s.record('b', s.ben, { sessionId: 's1' }));
      expect(await store.moveSession(s.ana, 's1', 's2')).toBe(1);
      expect(await store.listFor(s.ana)).toEqual([s.record('a', s.ana, { sessionId: 's2' })]);
      expect(await store.listFor(s.ben)).toEqual([s.record('b', s.ben, { sessionId: 's1' })]);
      await store.save(s.record('a', s.ana));
      expect(await store.listFor(s.ana)).toEqual([s.record('a', s.ana)]);
    },
  },
];

export const pushSubscriptionStoreConformance: SharedExamples<
  PushSubscriptionStore | Promise<PushSubscriptionStore>
> = sharedExamples('a push subscription store', (subject) => {
  for (const check of PUSH_SUBSCRIPTION_STORE_CHECKS) {
    test(check.name, async () => {
      await check.run(await subject());
    });
  }
});
