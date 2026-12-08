// Single responsibility: push subscriptions in Postgres — `x_push_subscriptions`, a framework table
// applied by the boot (`@ultimat3/cli`'s `FRAMEWORK_SCHEMA`) the way `x_jobs` and `x_notify_inbox`
// are, never an `entity()` an app's `x db gen` would own. Statements are spelled out so the one in
// a log is the one to run.

import type { PgExecutor } from '@ultimat3/core';
import { PwaPushEndpointHeldError } from './errors';
import type { PushSubscriptionRecord } from './push';
import type { PushSubscriptionStore } from './push-store';
import { assertSubscriber } from './push-store';

/**
 * The holder's re-subscribe updates its keys, locale, zone and session — the device now belongs to
 * the sign-in that re-subscribed it; `created_at` stays first. The
 * `where` makes a row another actor holds a conflict that writes NOTHING and returns no row — the
 * refusal decided by the statement itself, under the row lock, never by a read before it.
 */
const SQL_PUSH_SAVE = `
insert into x_push_subscriptions
  (endpoint, actor_id, p256dh, auth, locale, time_zone, expiration_time, created_at, session_id)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
on conflict (endpoint) do update set
  p256dh = excluded.p256dh, auth = excluded.auth,
  locale = excluded.locale, time_zone = excluded.time_zone,
  expiration_time = excluded.expiration_time, session_id = excluded.session_id
where x_push_subscriptions.actor_id = excluded.actor_id
returning endpoint
`;

/** `collate "C"`: the memory store orders by code point, and one order is the contract. */
const SQL_PUSH_LIST = `
select endpoint, actor_id, p256dh, auth, locale, time_zone, expiration_time, created_at, session_id
from x_push_subscriptions where actor_id = $1 order by endpoint collate "C"
`;

/** `$2` null deletes whoever holds it; an unsubscribe names its owner. */
const SQL_PUSH_REMOVE = `
delete from x_push_subscriptions
where endpoint = $1 and ($2::text is null or actor_id = $2)
returning endpoint
`;

/** The row as the sender read it: a re-subscribe in between changed keys or expiry, and it stays. */
const SQL_PUSH_REMOVE_EXACT = `
delete from x_push_subscriptions
where endpoint = $1 and actor_id = $2 and p256dh = $3 and auth = $4
  and expiration_time is not distinct from $5
returning endpoint
`;

/**
 * A sign-in's end (`PushSessionEnd`): `$2` the ended session, or `$3` the one kept (`null` none).
 * A row with no session goes with either — it belongs to no sign-in, so nothing narrower finds it.
 */
const SQL_PUSH_REMOVE_FOR_SESSION = `
delete from x_push_subscriptions
where actor_id = $1
  and (session_id is null
    or ($2::text is not null and session_id = $2)
    or ($2::text is null and ($3::text is null or session_id <> $3)))
returning endpoint
`;

/** A rotated session: the same sign-in under a new id keeps its devices. */
const SQL_PUSH_MOVE_SESSION = `
update x_push_subscriptions set session_id = $3
where actor_id = $1 and session_id = $2
returning endpoint
`;

/**
 * The ended sessions of a creation-time sweep, named by the event. Each pair is the actor and the
 * session it held, so another actor's device is never taken by a colliding session id.
 */
const SQL_PUSH_REMOVE_SESSIONS_BY_ID = `
delete from x_push_subscriptions
where (actor_id, session_id) in (select * from unnest($1::text[], $2::text[]))
returning endpoint
`;

/**
 * LEGACY FALLBACK for an adapter that cannot name the sessions it swept. `created_at` is the
 * subscription's time, not the session's, so this can over- and under-remove. Kept only for those
 * listeners; a new sweep deletes by session id.
 */
const SQL_PUSH_REMOVE_BEFORE = `
delete from x_push_subscriptions
where created_at < to_timestamp($1 / 1000.0)
  and ($2::text is null or actor_id = $2)
returning endpoint
`;

interface PushDbRow {
  readonly endpoint: string;
  readonly actor_id: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly locale: string;
  readonly time_zone: string;
  readonly expiration_time: number | string | null;
  readonly created_at: Date | string;
  readonly session_id: string | null;
}

const fromRow = (row: PushDbRow): PushSubscriptionRecord => ({
  endpoint: row.endpoint,
  keys: { p256dh: row.p256dh, auth: row.auth },
  locale: row.locale,
  timeZone: row.time_zone,
  actorId: row.actor_id,
  // Absent, never `null`, as `pushSubscribe` writes a record with no session.
  ...(typeof row.session_id === 'string' ? { sessionId: row.session_id } : {}),
  // `bigint` arrives as a string from some drivers; it is epoch milliseconds either way.
  expirationTime: row.expiration_time === null ? null : Number(row.expiration_time),
  createdAt: (row.created_at instanceof Date ? row.created_at : new Date(row.created_at)).getTime(),
});

export interface PostgresPushSubscriptionStoreOptions {
  /** `@ultimat3/db`'s `dbExecutor()` — `Bun.sql` does not satisfy it. */
  readonly executor: PgExecutor;
}

export function postgresPushSubscriptionStore(
  options: PostgresPushSubscriptionStoreOptions,
): PushSubscriptionStore {
  const { executor } = options;
  return {
    async save(record) {
      assertSubscriber(record);
      const written = await executor.query(SQL_PUSH_SAVE, [
        record.endpoint,
        record.actorId,
        record.keys.p256dh,
        record.keys.auth,
        record.locale,
        record.timeZone,
        record.expirationTime,
        new Date(record.createdAt),
        record.sessionId ?? null,
      ]);
      if (written.length === 0) throw new PwaPushEndpointHeldError();
    },
    async listFor(actorId) {
      return (await executor.query<PushDbRow>(SQL_PUSH_LIST, [actorId])).map(fromRow);
    },
    async remove(endpoint, actorId) {
      const rows = await executor.query(SQL_PUSH_REMOVE, [endpoint, actorId ?? null]);
      return rows.length > 0;
    },
    async removeExact({ endpoint, actorId, keys, expirationTime }) {
      const rows = await executor.query(SQL_PUSH_REMOVE_EXACT, [
        endpoint,
        actorId,
        keys.p256dh,
        keys.auth,
        expirationTime,
      ]);
      return rows.length > 0;
    },
    async removeForSession(end) {
      const rows = await executor.query(SQL_PUSH_REMOVE_FOR_SESSION, [
        end.actorId,
        'sessionId' in end ? end.sessionId : null,
        'sessionId' in end ? null : end.keepSessionId,
      ]);
      return rows.length;
    },
    async moveSession(actorId, from, to) {
      return (await executor.query(SQL_PUSH_MOVE_SESSION, [actorId, from, to])).length;
    },
    async removeForSessionsById(ends) {
      const actorIds = ends.map((end) => end.actorId);
      const sessionIds = ends.map((end) => ('sessionId' in end ? end.sessionId : null));
      const rows = await executor.query(SQL_PUSH_REMOVE_SESSIONS_BY_ID, [actorIds, sessionIds]);
      return rows.length;
    },
    async removeForSessionsBefore(cutoff, actorId) {
      const rows = await executor.query(SQL_PUSH_REMOVE_BEFORE, [cutoff, actorId ?? null]);
      return rows.length;
    },
  };
}
