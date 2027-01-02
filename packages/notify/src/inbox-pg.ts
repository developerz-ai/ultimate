// The shared in-app inbox: one Postgres table, applied by the boot the way `x_jobs` is.
// Statements are spelled out so an agent can run the exact one it saw in a log.

import type { PgExecutor } from '@ultimat3/core';
import { finiteCount, isUuid, UltimateError, uuidV7 } from '@ultimat3/core';
import { purgeInBatches } from '@ultimat3/jobs/adapter';
import type { InboxRow, InboxStore, InboxWrite } from './inbox';
import { DEFAULT_INBOX_PAGE, inboxApart, inboxRowSaid } from './inbox';
import { PURGE_BOUNDS } from './purge-batches';
import type { Owned } from './tenant-key';
import { ownIdOf } from './tenant-key';

/**
 * `unique (recipient, notifier, key)` is what makes `add` idempotent, and it is the same identity
 * the delivery ledger claims on — one notification, one row, however many times the job replays.
 *
 * The unread badge wants a PARTIAL index on `read_at is null`, which is the query that runs on
 * every page load. It is spelled out here because this table is DDL rather than an `entity()`
 * declaration, so nothing has to work around the invariant DSL's missing null predicate. It holds
 * `created_at` too, for the unread PAGE: without it a person with 50,000 read rows had them all
 * walked for ten. It took the place of `x_notify_inbox_unread_idx`, dropped once it is there.
 *
 * `created_at` alone is a BRIN, for the sweep, and `autosummarize`: a block range nothing has summed up
 * yet is read whole, and those written since the last vacuum are not. NOT a btree `(created_at) where read_at is null`: the
 * planner then walks that one for the unread page (measured at 950,000 rows: 313 ms against 0.13).
 *
 * Said plain: the migrate step builds them `concurrently` where the table is large, and leaves one that
 * is there under its name alone.
 */
export const SQL_NOTIFY_INBOX_TABLE = `
create table if not exists x_notify_inbox (
  id         uuid        primary key,
  recipient  text        not null,
  notifier   text        not null,
  key        text        not null,
  params     jsonb       not null,
  created_at timestamptz not null default now(),
  seen_at    timestamptz,
  read_at    timestamptz,
  unique (recipient, notifier, key)
);

create index if not exists x_notify_inbox_page_idx
  on x_notify_inbox (recipient, created_at desc, id);

create index if not exists x_notify_inbox_unread_page_idx
  on x_notify_inbox (recipient, created_at desc) where read_at is null;

create index if not exists x_notify_inbox_unseen_idx
  on x_notify_inbox (recipient) where seen_at is null;

create index if not exists x_notify_inbox_created_brin
  on x_notify_inbox using brin (created_at) with (autosummarize = on);

drop index if exists x_notify_inbox_unread_idx;

alter table x_notify_inbox add column if not exists tenant_id text;
alter table x_notify_inbox add column if not exists own_id uuid;

create unique index if not exists x_notify_inbox_own_idx
  on x_notify_inbox (own_id) where own_id is not null;
`;

/** `tenant_id` is for reading back a row kept apart. */
const COLUMNS = 'id, recipient, notifier, key, params, created_at, seen_at, read_at, tenant_id';

/**
 * Convergent: a second write of the same notification returns the FIRST row rather than moving
 * its timestamps, so replaying the job leaves a message the user already read still read.
 *
 * At the plain key, or, where another org's row is seen there, at the org's own place (`$8`,
 * `tenant-key.ts`). `on conflict` names no index, for either insert may meet either one: the key's, or
 * the one over `own_id` (`$9`), which holds whatever became of the other org's row in between.
 *
 * What is there already is the org's own row, or one an older release wrote, which names no org and is
 * taken for the caller's.
 */
export const SQL_NOTIFY_INBOX_ADD = `
with plain as (
  insert into x_notify_inbox
    (id, recipient, notifier, key, params, created_at, tenant_id, own_id)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb, $6::timestamptz, $7::text, $9::uuid)
  on conflict do nothing
  returning ${COLUMNS}
), apart as (
  insert into x_notify_inbox
    (id, recipient, notifier, key, params, created_at, tenant_id, own_id)
  select $1::uuid, $2::text, $8::text, '', $5::jsonb, $6::timestamptz, $7::text, $9::uuid
  where not exists (select 1 from plain) and exists (
    select 1 from x_notify_inbox
    where recipient = $2 and notifier = $3 and key = $4 and tenant_id <> $7
  )
  on conflict do nothing
  returning ${COLUMNS}
), kept as (
  select ${COLUMNS} from x_notify_inbox
  where (own_id = $9 or (recipient = $2 and notifier = $3 and key = $4
      and (tenant_id is null or $7 is null)))
    and not exists (select 1 from plain) and not exists (select 1 from apart)
  order by own_id nulls last
  limit 1
)
select ${COLUMNS} from plain
union all
select ${COLUMNS} from apart
union all
select ${COLUMNS} from kept
`;

/**
 * How often a statement that answered nothing is sent again. Under READ COMMITTED a write that waited
 * for another's of the same row does nothing once that one commits, and cannot see it either: its
 * snapshot is older. The next one can. Two such waits may follow each other, one at each place.
 */
const MAX_LOOKS = 4;

/**
 * Newest first, `(created_at desc, notifier, key)` — unique within a recipient by the table's own
 * `unique (recipient, notifier, key)`, so the order is total and a bounded page cannot drop or
 * repeat a row when two notifications land in the same millisecond.
 *
 * `collate "C"` and not the column's collation: `memoryInboxStore` compares the same two
 * columns by CODE POINT, and a database initialised under an ICU or a `en_US.UTF-8` collation
 * orders text by locale rules — case-insensitively, ignoring punctuation at the first level — so
 * the two stores would disagree on exactly the Unicode keys nobody writes a test for. `id` was the
 * tail until 2026-09-06 and could not be: a UUIDv7 ordered by its 16 bytes here and a
 * `JSON.stringify([recipient, notifier, key])` ordered by code point there is two total orders that
 * agree on nothing.
 */
export const SQL_NOTIFY_INBOX_PAGE = `
select ${COLUMNS} from x_notify_inbox
where recipient = $1 and ($2::boolean is not true or read_at is null)
order by created_at desc, notifier collate "C", key collate "C"
limit $3
`;

export const SQL_NOTIFY_INBOX_UNREAD = `
select count(*)::int as unread from x_notify_inbox where recipient = $1 and read_at is null
`;

/** Scoped by recipient, so an id somebody else named is not found and not written. */
export const SQL_NOTIFY_INBOX_MARK_READ = `
update x_notify_inbox set read_at = $3
where recipient = $1 and id = any($2::uuid[]) and read_at is null
returning id
`;

/**
 * Both windows in ONE statement, and each half is inert when its window is absent: a `null`
 * cutoff makes its `is not null` guard false, so the other half runs alone. One round trip, and
 * — more importantly — no way to express "purge read rows" and "purge unread rows" as two
 * statements that could disagree about which rows are which.
 *
 * A READ row ages from `read_at` and an UNREAD one from `created_at`. Ageing a read row from
 * `created_at` would delete a notification the moment the recipient opened it, if it happened to
 * be old — which is the opposite of what a read window means. `created_at < $1` beside it is what the
 * index is asked, or each sweep reads the table end to end. It keeps no row for good: one that says it
 * was read BEFORE it was written (two clocks, or an `at` of the caller's) goes once both are due.
 *
 * At most `$3` rows, and no order among them: the sweep comes back until a batch is not full.
 *
 * `for update`, so each row is locked as it is picked: one somebody opens in between is waited for, asked
 * again and passed over, and the next one due takes its place. Asked in the delete alone it left a batch
 * one short, which reads as the last.
 */
export const SQL_NOTIFY_INBOX_PURGE = `
delete from x_notify_inbox where id = any(array(
  select id from x_notify_inbox
  where ($1::timestamptz is not null and created_at < $1 and read_at < $1)
     or ($2::timestamptz is not null and created_at < $2 and read_at is null)
  limit $3
  for update
))
returning id
`;

export const SQL_NOTIFY_INBOX_MARK_SEEN = `
update x_notify_inbox set seen_at = $2 where recipient = $1 and seen_at is null returning id
`;

interface InboxDbRow {
  readonly id: string;
  readonly recipient: string;
  readonly notifier: string;
  readonly key: string;
  readonly params: unknown;
  readonly created_at: Date | string;
  readonly seen_at: Date | string | null;
  readonly read_at: Date | string | null;
  readonly tenant_id?: string | null;
}

const asDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

const ownerOf = ({ tenant_id: tenant }: InboxDbRow): Owned =>
  typeof tenant === 'string' ? { tenant } : {};

const toRow = (row: InboxDbRow): InboxRow =>
  inboxRowSaid(
    {
      id: row.id,
      recipient: row.recipient,
      notifier: row.notifier,
      key: row.key,
      params: row.params,
      createdAt: asDate(row.created_at),
      seenAt: row.seen_at === null ? null : asDate(row.seen_at),
      readAt: row.read_at === null ? null : asDate(row.read_at),
    },
    ownerOf(row),
  );

export interface PostgresInboxStoreOptions {
  readonly executor: PgExecutor;
  /**
   * Ids for new rows. A `random = Math.random` default parameter is this repo's injectable seam
   * and this is the same shape: a test that needs a fixed id passes one, and shipped source never
   * calls a die it cannot control.
   */
  readonly newId?: () => string;
}

/**
 * The two cutoffs, each `undefined` where its window is unset. Never a single window: the axiom-8
 * objection to sweeping an inbox is only about UNREAD messages, so the two have to be separately
 * expressible or an app that wants read notices gone in a month is forced to choose between
 * deleting unread ones too and sweeping nothing.
 */
export interface InboxPurgeBefore {
  readonly read?: Date | undefined;
  readonly unread?: Date | undefined;
}

/**
 * The Postgres inbox's own wider type. `purgeBefore` is HERE and not on `InboxStore` for the
 * reason `PostgresDeliveryLedger.purgeExpired` is not on `DeliveryLedger`: adding a method to the seam
 * every implementation must satisfy is a breaking change for an app that wrote its own.
 */
export interface PostgresInboxStore extends InboxStore {
  purgeBefore(before: InboxPurgeBefore): Promise<number>;
}

export function postgresInboxStore(options: PostgresInboxStoreOptions): PostgresInboxStore {
  const { executor } = options;
  const newId = options.newId ?? uuidV7;

  return {
    async add({ tenant, ...write }: InboxWrite) {
      const id = newId();
      const { recipient, notifier, key, params, createdAt } = write;
      const own =
        tenant === undefined
          ? [null, null, null]
          : [tenant, inboxApart(tenant, write).notifier, ownIdOf(tenant, recipient, notifier, key)];
      const values = [id, recipient, notifier, key, JSON.stringify(params), createdAt, ...own];
      for (let look = 0; look < MAX_LOOKS; look += 1) {
        const [row] = await executor.query<InboxDbRow>(SQL_NOTIFY_INBOX_ADD, values);
        if (row !== undefined) return toRow(row);
      }
      // Said aloud, for the job to retry: answered as written, the message would be nowhere.
      throw new UltimateError({
        code: 'X_INVARIANT',
        cause: `the inbox write for notifier "${notifier}" stored no row and met none in ${String(MAX_LOOKS)} looks: postgresInboxStore({ newId }) answered an id another row has, or the row was written and deleted between every two looks`,
        fix: 'psql "$DATABASE_URL" -c "select id, notifier, created_at from x_notify_inbox order by created_at desc limit 10"',
        meta: { notifier, looks: MAX_LOOKS },
      });
    },
    async list(query) {
      // Screened here and not left to Postgres: this number is bound straight into `limit $3`, and
      // what a driver does with a `NaN` parameter is the driver's business — the memory store beside
      // it answered `[]` for the same input. `??` cannot see it, because `NaN` is not nullish.
      const limit = finiteCount(
        'postgresInboxStore',
        'limit',
        query.limit ?? DEFAULT_INBOX_PAGE,
        0,
      );
      const rows = await executor.query<InboxDbRow>(SQL_NOTIFY_INBOX_PAGE, [
        query.recipient,
        query.unreadOnly === true,
        limit,
      ]);
      return rows.map(toRow);
    },
    async unreadCount(recipient) {
      const rows = await executor.query<{ unread: number }>(SQL_NOTIFY_INBOX_UNREAD, [recipient]);
      return rows[0]?.unread ?? 0;
    },
    async markRead(input) {
      // The ids are NAMED by the caller and bound into `any($2::uuid[])`, so one that is not a
      // uuid is Postgres 22P02 out of a method whose contract says an id belonging to nobody is
      // simply absent — the memory store skips it. Raising would lose the whole batch: nineteen
      // good ids marked by nobody because a twentieth was a typo. Screened, never cast: a
      // `id::text = any($2)` would answer the same and give up the primary key index.
      const ids = [...input.ids].filter(isUuid);
      // No round trip for a batch that can match nothing — `any('{}')` costs a statement to
      // answer what this line already knows.
      if (ids.length === 0) return 0;
      const rows = await executor.query<{ id: string }>(SQL_NOTIFY_INBOX_MARK_READ, [
        input.recipient,
        ids,
        input.at,
      ]);
      return rows.length;
    },
    async purgeBefore(before) {
      // Neither window set is not an error and not a no-op to leave to Postgres: the statement
      // would run, match nothing and cost a scan on every hourly sweep of every app that never
      // configured retention, which is every app by default.
      if (before.read === undefined && before.unread === undefined) return 0;
      return purgeInBatches(async (limit) => {
        const rows = await executor.query<{ id: string }>(SQL_NOTIFY_INBOX_PURGE, [
          before.read ?? null,
          before.unread ?? null,
          limit,
        ]);
        return rows.length;
      }, PURGE_BOUNDS);
    },
    async markSeen(input) {
      const rows = await executor.query<{ id: string }>(SQL_NOTIFY_INBOX_MARK_SEEN, [
        input.recipient,
        input.at,
      ]);
      return rows.length;
    },
  };
}
