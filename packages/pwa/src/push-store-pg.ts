import { PwaPushEndpointHeldError, PwaPushSubscriptionInvalidError } from './errors';
import type { PushSubscriptionRecord } from './push';
import type { PushSubscriptionStore } from './push-store';
import { assertSubscriber } from './push-store';

import { PwaPushSubscriptionConflictError } from './errors';

/**
 * The holder's re-subscribe updates its keys, locale and zone; `created_at` stays first.
 * `on conflict` still updates the existing row (whose actor and keys stay), so delivery
 * still goes to its owner and this save is refused.
 */
const SQL_PUSH_SAVE = `
insert into x_push_subscriptions
  (endpoint, actor_id, p256dh, auth, locale, time_zone, expiration_time, created_at)
values
  ($1, $2, $3, $4, $5, $6, $7, $8)
on conflict (endpoint) do update set
  actor_id = excluded.actor_id,
  p256dh = excluded.p256dh,
  auth = excluded.auth,
  locale = excluded.locale,
  time_zone = excluded.time_zone,
  expiration_time = excluded.expiration_time
returning endpoint
`;

const SQL_PUSH_LIST = `
select endpoint, actor_id, p256dh, auth, locale, time_zone, expiration_time, created_at
from x_push_subscriptions where actor_id = $1 order by endpoint collate "C"
`;

const SQL_PUSH_GET = `
select endpoint, actor_id, p256dh, auth, locale, time_zone, expiration_time, created_at
from x_push_subscriptions where endpoint = $1
`;

const SQL_PUSH_REMOVE = `
delete from x_push_subscriptions
where endpoint = $1 and ($2::text is null or actor_id = $2)
`;

export function postgresPushSubscriptionStore({ executor }: { executor: { query: <T>(sql: string, params: readonly unknown[]) => Promise<T[]> } }) {
  return {
    async save(record) {
      assertSubscriber(record);
      const existing = (await executor.query<PushDbRow>(SQL_PUSH_GET, [record.endpoint]))[0];
      if (existing !== undefined && existing.actor_id !== record.actorId) {
        // One browser, one subscription: an endpoint another actor holds is not handed over,
        // so delivery still goes to whoever created it and its keys stay theirs.
        throw new PwaPushSubscriptionConflictError({
          endpoint: record.endpoint,
          actorId: existing.actor_id,
        });
      }
      await executor.query(SQL_PUSH_SAVE, [
        record.endpoint,
        record.actorId,
        record.keys.p256dh,
        record.keys.auth,
        record.locale ?? 'en',
        record.time_zone ?? 'Europe/Berlin',
        record.expiration_time ?? null,
        record.createdAt ?? new Date(),
      ]);
    },

    async listFor(actorId) {
      return (await executor.query<PushDbRow>(SQL_PUSH_LIST, [actorId])).map(fromRow);
    },

    async get(endpoint) {
      return (await executor.query<PushDbRow>(SQL_PUSH_GET, [endpoint])).map(fromRow)[0];
    },

    async remove(endpoint, actorId) {
      const rows = await executor.query(SQL_PUSH_REMOVE, [endpoint, actorId ?? null]);
      return rows.length > 0;
    },
  };
}

type PushDbRow = {
  endpoint: string;
  actor_id: string;
  p256dh: string;
  auth: string;
  locale: string;
  time_zone: string;
  expiration_time: Date | null;
  created_at: string;
};

function fromRow(row: PushDbRow): PushSubscriptionRecord {
  return {
    endpoint: row.endpoint,
    actorId: row.actor_id,
    keys: { p256dh: row.p256dh, auth: row.auth },
    locale: row.locale,
    time_zone: row.time_zone,
    expiration_time: row.expiration_time,
    createdAt: new Date(row.created_at),
  };
}
