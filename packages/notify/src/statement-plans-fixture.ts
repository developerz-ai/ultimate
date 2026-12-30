// What `statement-plans.live.test.ts` plans this package's statements against, and how each is called:
// an inbox and a ledger past the size at which a wrong plan is one the planner merely prefers, and one
// person whose inbox is a quarter of it, read years ago but for a handful.

import {
  SQL_NOTIFY_DIGEST_APPEND,
  SQL_NOTIFY_DIGEST_DRAIN,
  SQL_NOTIFY_DIGEST_SEAL,
  SQL_NOTIFY_DIGESTS_PURGE,
} from './digest-pg';
import {
  SQL_NOTIFY_INBOX_ADD,
  SQL_NOTIFY_INBOX_FIND,
  SQL_NOTIFY_INBOX_MARK_READ,
  SQL_NOTIFY_INBOX_MARK_SEEN,
  SQL_NOTIFY_INBOX_PAGE,
  SQL_NOTIFY_INBOX_PURGE,
  SQL_NOTIFY_INBOX_UNREAD,
} from './inbox-pg';
import {
  SQL_NOTIFY_CLAIM,
  SQL_NOTIFY_CLAIM_APART,
  SQL_NOTIFY_DELIVERIES_PURGE,
  SQL_NOTIFY_FIND,
  SQL_NOTIFY_SETTLE,
} from './ledger-pg';
import {
  SQL_PUSH_DEVICE_BAD_TOKEN,
  SQL_PUSH_DEVICE_BAD_TOKEN_CLEAR,
  SQL_PUSH_DEVICE_LIST,
  SQL_PUSH_DEVICE_REMOVE,
  SQL_PUSH_DEVICE_SAVE,
} from './push-device-pg';

export const SEEDED_FLOOR = {
  x_notify_inbox: 200_000,
  x_notify_deliveries: 200_000,
  x_notify_digests: 20_000,
  x_push_devices: 20_000,
} as const;

/** The person with 50,000 rows, all read and seen but the last ten. */
const HEAVY = 'ana';
const DAY_MS = 86_400_000;

const inbox = (recipient: string, count: number, days: number, open: string): string => `
insert into x_notify_inbox (id, recipient, notifier, key, params, created_at, seen_at, read_at)
select gen_random_uuid(), ${recipient}, 'post.liked', 'k' || g, '{"n":1}'::jsonb, at,
       case when ${open} then null else at + interval '1 hour' end,
       case when ${open} then null else at + interval '1 hour' end
  from (select g, now() - (${count} - g)::bigint * interval '${days} days' / ${count} as at
          from generate_series(1, ${count}) g) rows`;

/** Oldest first within each, as an inbox is written. Ends as autovacuum would leave the tables. */
export const SEED_STATEMENTS: readonly string[] = [
  inbox(`'p' || (g % 5000)`, 150_000, 90, 'g % 20 = 0'),
  inbox(`'${HEAVY}'`, 50_000, 90, 'g > 49990'),
  `insert into x_notify_deliveries (notifier, key, recipient, channel, status, at, claim_id)
   select 'post.liked', 'k' || g, 'p' || (g % 5000), 'email', 'sent',
          now() - (200000 - g)::bigint * interval '48 hours' / 200000, gen_random_uuid()
     from generate_series(1, 200000) g`,
  `insert into x_notify_digests (recipient, notifier, channel, group_key, events, ends_at, appended_by)
   select 'p' || g, 'post.liked', 'email', 'g', '[]'::jsonb,
          now() + interval '1 hour' - g * interval '1 minute', array['r' || g]
     from generate_series(1, 20000) g`,
  `insert into x_push_devices (platform, token, actor_id, locale, time_zone)
   select 'ios', 't' || g, 'p' || (g % 5000), 'en', 'UTC' from generate_series(1, 20000) g`,
  'vacuum analyze',
];

export interface PlannedStatement {
  readonly sql: string;
  readonly cases: readonly {
    readonly label: string;
    readonly params: readonly unknown[];
    /** How many rows a sweep deletes: its batch, where more are due. */
    readonly deletes?: number;
  }[];
}

/** Every statement, called as its store calls it, at the database's own `now`. */
export function planned(now: number): Readonly<Record<string, PlannedStatement>> {
  const at = new Date(now);
  const ago = (days: number) => new Date(now - days * DAY_MS);
  const id = '00000000-0000-4000-8000-000000000001';
  const one = (...params: readonly unknown[]) => [{ label: 'as called', params }];
  const delivery = ['post.liked', 'k7', 'p7', 'email'] as const;
  const apart = '["email","org-a","k7"]';
  const slot = ['p7', 'post.liked', 'email', 'g'] as const;
  const page = (label: string, recipient: string, unreadOnly: boolean) => ({
    label,
    params: [recipient, unreadOnly, 50],
  });
  return {
    SQL_NOTIFY_INBOX_ADD: {
      sql: SQL_NOTIFY_INBOX_ADD,
      cases: one(id, HEAVY, 'post.liked', 'new', '{}', at, 'org-a', '["post.liked","org-a","new"]'),
    },
    SQL_NOTIFY_INBOX_FIND: { sql: SQL_NOTIFY_INBOX_FIND, cases: one(HEAVY, 'post.liked', 'k7') },
    SQL_NOTIFY_INBOX_PAGE: {
      sql: SQL_NOTIFY_INBOX_PAGE,
      cases: [
        page('the newest of 50,000', HEAVY, false),
        page('the ten unread of 50,000', HEAVY, true),
        page('a small inbox', 'p7', true),
      ],
    },
    SQL_NOTIFY_INBOX_UNREAD: { sql: SQL_NOTIFY_INBOX_UNREAD, cases: one(HEAVY) },
    SQL_NOTIFY_INBOX_MARK_READ: {
      sql: SQL_NOTIFY_INBOX_MARK_READ,
      cases: one(HEAVY, `{${id}}`, at),
    },
    SQL_NOTIFY_INBOX_MARK_SEEN: { sql: SQL_NOTIFY_INBOX_MARK_SEEN, cases: one(HEAVY, at) },
    SQL_NOTIFY_INBOX_PURGE: {
      sql: SQL_NOTIFY_INBOX_PURGE,
      cases: [
        { label: 'nothing due', params: [ago(100), ago(100), 5_000], deletes: 0 },
        {
          ...{ label: 'read ones due, more than a batch', params: [ago(30), null, 5_000] },
          deletes: 5_000,
        },
      ],
    },
    SQL_NOTIFY_CLAIM: {
      sql: SQL_NOTIFY_CLAIM,
      cases: one(...delivery, at, id, ago(1), 'org-a', apart),
    },
    SQL_NOTIFY_CLAIM_APART: {
      sql: SQL_NOTIFY_CLAIM_APART,
      cases: one('post.liked', '', 'p7', apart, at, id, ago(1), 'org-a', 'k7', 'email'),
    },
    SQL_NOTIFY_SETTLE: {
      sql: SQL_NOTIFY_SETTLE,
      cases: one(...delivery, 'sent', at, id, 'org-a'),
    },
    SQL_NOTIFY_FIND: { sql: SQL_NOTIFY_FIND, cases: one(...delivery) },
    SQL_NOTIFY_DELIVERIES_PURGE: {
      sql: SQL_NOTIFY_DELIVERIES_PURGE,
      cases: [
        { label: 'nothing due', params: [ago(3), 5_000], deletes: 0 },
        { label: 'half the ledger due', params: [ago(1), 5_000], deletes: 5_000 },
      ],
    },
    SQL_NOTIFY_DIGEST_APPEND: {
      sql: SQL_NOTIFY_DIGEST_APPEND,
      cases: one(...slot, '[]', new Date(now + DAY_MS), at, 'r:p7'),
    },
    SQL_NOTIFY_DIGEST_SEAL: { sql: SQL_NOTIFY_DIGEST_SEAL, cases: one(...slot, at) },
    SQL_NOTIFY_DIGEST_DRAIN: { sql: SQL_NOTIFY_DIGEST_DRAIN, cases: one(...slot, at) },
    SQL_NOTIFY_DIGESTS_PURGE: {
      sql: SQL_NOTIFY_DIGESTS_PURGE,
      cases: [{ label: 'half the windows due', params: [ago(7), 1_000], deletes: 1_000 }],
    },
    SQL_PUSH_DEVICE_SAVE: {
      sql: SQL_PUSH_DEVICE_SAVE,
      cases: one('ios', 't7', 'p8', 'en', 'UTC', at),
    },
    SQL_PUSH_DEVICE_LIST: { sql: SQL_PUSH_DEVICE_LIST, cases: one('p7') },
    SQL_PUSH_DEVICE_REMOVE: { sql: SQL_PUSH_DEVICE_REMOVE, cases: one('ios', 't7', null) },
    SQL_PUSH_DEVICE_BAD_TOKEN: { sql: SQL_PUSH_DEVICE_BAD_TOKEN, cases: one('ios', 't7') },
    SQL_PUSH_DEVICE_BAD_TOKEN_CLEAR: {
      sql: SQL_PUSH_DEVICE_BAD_TOKEN_CLEAR,
      cases: one('ios', 't7'),
    },
  };
}
