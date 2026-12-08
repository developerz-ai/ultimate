// Single responsibility: where push subscriptions live — the seam, and the in-memory store a test
// or a single process uses. The Postgres store is `push-store-pg.ts`.
//
// A subscription is keyed by its ENDPOINT and HELD by one actor. A save by that actor updates it;
// a save by anyone else is refused (`X_PWA_PUSH_ENDPOINT_HELD`): an endpoint is a capability URL —
// in a log, a support ticket, a shared screenshot — never proof of holding the browser, and moving
// it on the say-so of whoever submits it would hand one person's notifications to another. A
// second person signing in on the same browser gets a NEW endpoint instead: `subscribeToPush`
// replaces the browser's subscription on that refusal, and the old row meets its 404/410.

import { PwaPushEndpointHeldError, PwaPushSubscriptionInvalidError } from './errors';
import type { PushSubscriptionRecord } from './push';

/**
 * Which row, exactly, as the sender read it: its endpoint, its holder, the keys a message was
 * encrypted for and the expiry it was judged by — a re-subscribe changes keys or expiry.
 */
export type PushSubscriptionRef = Pick<
  PushSubscriptionRecord,
  'endpoint' | 'actorId' | 'keys' | 'expirationTime'
>;

/**
 * Which devices a sign-in's end takes, always of one actor. Either form also takes the actor's rows
 * with no `sessionId`: such a row belongs to no sign-in, so no narrower end could ever find it.
 *
 * - `{ sessionId }`: that session's devices — one session signed out or revoked.
 * - `{ keepSessionId }`: every device but that session's; `null` keeps none — sign out everywhere
 *   else, every session revoked, the account disabled.
 */
export type PushSessionEnd =
  | { readonly actorId: string; readonly sessionId: string }
  | { readonly actorId: string; readonly keepSessionId: string | null };

export interface PushSubscriptionStore {
  /**
   * Insert, or update the holder's own endpoint with its new keys and locale. An endpoint another
   * actor holds is refused with `X_PWA_PUSH_ENDPOINT_HELD` and left as it was — decided in the
   * same statement as the write, so two racing saves cannot both win.
   */
  save(record: PushSubscriptionRecord): Promise<void>;
  /** Every subscription of one actor, ordered by endpoint (code point) — one order in both stores. */
  listFor(actorId: string): Promise<readonly PushSubscriptionRecord[]>;
  /**
   * Delete one endpoint. With `actorId`, only when it is that actor's — an unsubscribe names its
   * owner, so an endpoint somebody else holds is simply absent. Without, unconditionally.
   */
  remove(endpoint: string, actorId?: string): Promise<boolean>;
  /**
   * Delete a subscription AS IT WAS READ: only while its row still holds that actor, those keys and
   * that expiry;
   * `true` when a row went. The sender's answer to a 404/410 or an expiry — the keys are the ones the
   * message was encrypted for, so a browser that re-subscribed in between keeps its new
   * subscription. Both built-in stores implement it; a store without it gets `remove(endpoint)`
   * from the sender, as before it existed.
   */
  removeExact?(subscription: PushSubscriptionRef): Promise<boolean>;
  /**
   * Delete the devices a sign-in's end takes (`PushSessionEnd`) in one statement; answers how many.
   * Both built-in stores implement it; for a store without it the session listener lists the
   * actor's devices and removes each.
   */
  removeForSession?(end: PushSessionEnd): Promise<number>;
  /**
   * Move one actor's devices from a session id to its replacement — `rotateSession` gave the same
   * sign-in a new id. Answers how many moved. A store without it is read and re-saved instead.
   */
  moveSession?(actorId: string, from: string, to: string): Promise<number>;
  /**
   * Delete the listed actors' ended sessions' devices in one statement. Paired, so a session id
   * reused by another actor cannot take that actor's device. Authoritative for a creation-time
   * sweep whose event names its sessions: a device's row time is not its session's creation time,
   * so the cutoff cannot say which device actually ended. Optional; without it the listener removes
   * per session via `removeForSession` (or `listFor`/`remove`).
   */
  removeForSessionsById?(ends: readonly PushSessionEnd[]): Promise<number>;
  /**
   * LEGACY FALLBACK ONLY. Delete subscription rows created before `cutoff` (epoch ms), optionally
   * for one actor. `createdAt` is the subscription's time, not its session's: it can delete a
   * device on a session that survives and leave one on a session that ended. Only used for an
   * `ended-before` event from an adapter that cannot name the sessions it swept. Answers how many
   * removed.
   */
  removeForSessionsBefore?(cutoff: number, actorId?: string): Promise<number>;
}

/** Whether `end` takes this row of its actor. One rule, read by the memory store and the fallback. */
export function sessionEndTakes(end: PushSessionEnd, row: PushSubscriptionRecord): boolean {
  if (row.actorId !== end.actorId) return false;
  if (row.sessionId === undefined) return true;
  return 'sessionId' in end ? row.sessionId === end.sessionId : row.sessionId !== end.keepSessionId;
}

/**
 * A subscription belongs to a person. Screened in BOTH stores before anything is written, so a
 * record built outside `pushSubscribe` (untyped JS, a cast) is refused with one code in dev and in
 * production — not accepted by the memory store and a not-null violation from Postgres.
 */
export function assertSubscriber(record: PushSubscriptionRecord): void {
  const actorId: unknown = record.actorId;
  if (typeof actorId === 'string' && actorId !== '') return;
  throw new PwaPushSubscriptionInvalidError({
    field: 'actorId',
    reason: 'is not an actor id: a push subscription is stored for the person who subscribed',
    fix: 'await store.save({ ...record, actorId: ctx.actor.id })   // what pushSubscribe() stores; an anonymous visitor has no push subscription',
  });
}

const byEndpoint = (a: PushSubscriptionRecord, b: PushSubscriptionRecord): number =>
  a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0;

/** One process's subscriptions. Lost on restart, which is the right fate for a test's. */
export function memoryPushSubscriptionStore(): PushSubscriptionStore {
  const rows = new Map<string, PushSubscriptionRecord>();
  return {
    save(record) {
      // Rejected rather than thrown, as the Postgres store's `async save` rejects.
      try {
        assertSubscriber(record);
      } catch (error) {
        return Promise.reject(error);
      }
      const existing = rows.get(record.endpoint);
      if (existing !== undefined && existing.actorId !== record.actorId) {
        return Promise.reject(new PwaPushEndpointHeldError());
      }
      // The first `createdAt` survives a re-subscribe, as `on conflict do update` leaves it.
      rows.set(
        record.endpoint,
        existing === undefined ? record : { ...record, createdAt: existing.createdAt },
      );
      return Promise.resolve();
    },
    listFor(actorId) {
      return Promise.resolve(
        [...rows.values()].filter((row) => row.actorId === actorId).sort(byEndpoint),
      );
    },
    remove(endpoint, actorId) {
      const row = rows.get(endpoint);
      if (row === undefined || (actorId !== undefined && row.actorId !== actorId)) {
        return Promise.resolve(false);
      }
      rows.delete(endpoint);
      return Promise.resolve(true);
    },
    removeExact({ endpoint, actorId, keys, expirationTime }) {
      const row = rows.get(endpoint);
      if (
        row === undefined ||
        row.actorId !== actorId ||
        row.keys.p256dh !== keys.p256dh ||
        row.keys.auth !== keys.auth ||
        row.expirationTime !== expirationTime
      ) {
        return Promise.resolve(false);
      }
      rows.delete(endpoint);
      return Promise.resolve(true);
    },
    removeForSession(end) {
      let removed = 0;
      for (const row of [...rows.values()]) {
        if (!sessionEndTakes(end, row)) continue;
        rows.delete(row.endpoint);
        removed += 1;
      }
      return Promise.resolve(removed);
    },
    moveSession(actorId, from, to) {
      let moved = 0;
      for (const row of [...rows.values()]) {
        if (row.actorId !== actorId || row.sessionId !== from) continue;
        rows.set(row.endpoint, { ...row, sessionId: to });
        moved += 1;
      }
      return Promise.resolve(moved);
    },
    removeForSessionsBefore(cutoff, actorId) {
      let removed = 0;
      for (const row of [...rows.values()]) {
        if (actorId !== undefined && row.actorId !== actorId) continue;
        if (row.createdAt < cutoff) {
          rows.delete(row.endpoint);
          removed += 1;
        }
      }
      return Promise.resolve(removed);
    },
  };
}
