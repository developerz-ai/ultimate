// The shared delivery ledger: one Postgres table, `insert … on conflict` for the atomicity.
// Without it `replicas: 3` means a job replayed on another node sends a second copy of the same
// notification — the claim this replica took lives in its own heap and nowhere else.
//
// Statements are spelled out so an agent can run the exact one it saw in a log.

import type { PgExecutor } from '@ultimat3/core';
import { finiteCount, uuidV7 } from '@ultimat3/core';
import type { DeliveryClaim, DeliveryLedger, DeliveryRecord, DeliveryStatus } from './ledger';
import { DEFAULT_DELIVERY_RECLAIM_MS, isDeliveryStatus } from './ledger';
import { purgeInBatches } from './purge-batches';
import { ownIdOf, placeApart } from './tenant-key';

/**
 * Whose row it is: the org of the claim that holds it, and `null` once a pod of the release before has
 * claimed it since. That one moves `claim_id` and knows no org, so `tenant_id` alone still named the
 * org whose attempt had failed, and the delivery it then made was sent again by the next pod.
 */
const OWNER = '(case when tenant_claim_id = claim_id then tenant_id end)';

/**
 * Applied the way `SQL_JOBS_TABLE` and `SQL_IDEMPOTENCY_TABLE` are — by the boot, not by an app
 * migration. `create table if not exists` is a no-op against a database that already has it, so a
 * new column is added by `alter table … add column if not exists` and never by editing the
 * `create`.
 *
 * The unique key is an EXPRESSION index over `coalesce(recipient, '')` rather than a plain
 * four-column one. A bulk channel's claim covers the whole audience and so stores a NULL
 * recipient; NULLs are distinct in a unique index on every Postgres before 15, which would let
 * one bulk send be claimed an unbounded number of times. The stored value stays a true NULL —
 * only the index reads it as `''`.
 */
export const SQL_NOTIFY_DELIVERIES_TABLE = `
create table if not exists x_notify_deliveries (
  notifier   text        not null,
  key        text        not null,
  recipient  text,
  channel    text        not null,
  status     text        not null default 'sending',
  attempts   integer     not null default 1,
  at         timestamptz not null default now()
);

create unique index if not exists x_notify_deliveries_claim_idx
  on x_notify_deliveries (notifier, key, channel, coalesce(recipient, ''));

create index if not exists x_notify_deliveries_at_idx on x_notify_deliveries (at);

alter table x_notify_deliveries add column if not exists claim_id uuid;
alter table x_notify_deliveries add column if not exists tenant_id text;
alter table x_notify_deliveries add column if not exists tenant_claim_id uuid;
alter table x_notify_deliveries add column if not exists own_id uuid;
alter table x_notify_deliveries add column if not exists orgless boolean not null default false;

create unique index if not exists x_notify_deliveries_own_idx
  on x_notify_deliveries (own_id) where own_id is not null;
`;

const PLAIN =
  "notifier = $1 and key = $2 and channel = $4 and coalesce(recipient, '') = coalesce($3, '')";

/**
 * The claim, atomic in one statement, and a row back always means this caller owns the delivery and must
 * send. No row back means it went out, or another attempt holds it: `SQL_NOTIFY_FIND` says which.
 *
 * `plain` takes the key as the app said it. `again` takes over what is there: a row that is not `sent`
 * and not a live claim, and the org's own, or one no org is known of. `apart` takes the org's own place
 * (`$9`, `tenant-key.ts`), where another org's row is seen at the plain one.
 *
 * `on conflict` names no index, for either insert may meet either one: the place's, or the one over
 * `own_id` (`$10`). That one is what lets an org hold ONE claim: a sweep may free the plain place between
 * the look and the write, and two attempts then write to two places.
 *
 * `$7` is the job's clock minus the reclaim window, the rule `purgeExpired` states: `at` was written
 * by whichever process took the delivery, so `now()` here would measure two clocks' offset.
 *
 * `orgless`: a claim that named no org held this delivery before, and kept until it is sent.
 */
export const SQL_NOTIFY_CLAIM = `
with plain as (
  insert into x_notify_deliveries
    (notifier, key, recipient, channel, status, attempts, at, claim_id,
     tenant_id, tenant_claim_id, own_id)
  values ($1::text, $2::text, $3::text, $4::text, 'sending', 1, $5::timestamptz, $6::uuid,
    $8::text, $6::uuid, $10::uuid)
  on conflict do nothing
  returning orgless
), again as (
  update x_notify_deliveries
  set status = 'sending', attempts = attempts + 1, at = $5, claim_id = $6,
      tenant_id = coalesce(${OWNER}, $8), tenant_claim_id = $6, own_id = coalesce($10, own_id),
      orgless = orgless or ${OWNER} is null
  where not exists (select 1 from plain)
    and status <> 'sent' and (status <> 'sending' or at < $7::timestamptz)
    and (own_id = $10 or (${PLAIN} and (${OWNER} is null or $8 is null)
      and not exists (select 1 from x_notify_deliveries kept where kept.own_id = $10)))
  returning orgless
), apart as (
  insert into x_notify_deliveries
    (notifier, key, recipient, channel, status, attempts, at, claim_id,
     tenant_id, tenant_claim_id, own_id)
  select $1::text, '', $3::text, $9::text, 'sending', 1, $5::timestamptz, $6::uuid,
    $8::text, $6::uuid, $10::uuid
  where not exists (select 1 from plain) and not exists (select 1 from again)
    and exists (select 1 from x_notify_deliveries where ${PLAIN} and ${OWNER} <> $8)
  on conflict do nothing
  returning orgless
)
select orgless from plain
union all
select orgless from again
union all
select orgless from apart
`;

/**
 * How often a claim that answered nothing is made again, when what it met is gone, or free to take. Under
 * READ COMMITTED an insert that waited for another's of the same row does nothing once that one commits,
 * and cannot see it either: its snapshot is older. Two such waits may follow each other, one at each place.
 */
const MAX_LOOKS = 4;

/**
 * `claim_id = $7 and status = 'sending'` is a FENCE, as on `SQL_IDEMPOTENCY_SETTLE`, and BOTH halves
 * for the same reason: the id alone lets an attempt overwrite its own settlement, the status alone
 * lets a straggler settle the row its reclaimer is sending. A row an older version left `sending`
 * has no id, so nothing but a fresh claim settles it. `returning key` makes the refusal observable.
 */
export const SQL_NOTIFY_SETTLE = `
update x_notify_deliveries set status = $5, at = $6
where claim_id = $7::uuid and status = 'sending'
  and (own_id = $9::uuid or (${PLAIN} and (${OWNER} is null or $8::text is null)))
returning key
`;

/** The org's own row, wherever it is, before one at the plain place that no org is known of. */
export const SQL_NOTIFY_FIND = `
select notifier, key, recipient, channel, status, attempts, at, ${OWNER} as tenant_id
from x_notify_deliveries
where own_id = $6::uuid or (${PLAIN} and (${OWNER} is null or $5::text is null))
order by coalesce(own_id = $6::uuid, false) desc
limit 1
`;

interface DeliveryRow {
  readonly notifier: string;
  readonly key: string;
  readonly recipient: string | null;
  readonly channel: string;
  readonly status: string;
  readonly attempts: number;
  readonly at: Date | string;
  /** `OWNER`: whose it is, where that is known. */
  readonly tenant_id?: string | null;
}

/** Positional in the order every statement above declares, so the four share one builder. */
const argsOf = (claim: DeliveryClaim): readonly unknown[] => [
  claim.notifier,
  claim.key,
  claim.recipient,
  claim.channel,
];

/**
 * Delete every claim older than the window, and answer how many. `at` is the claim's own
 * timestamp and `SQL_NOTIFY_SETTLE` moves it, so a row ages from its LAST attempt rather than its
 * first — a delivery still being retried is never swept out from under the retry.
 *
 * Unconditional on status, deliberately. A `sending` row past the window belonged to a process
 * that died and never came back; keeping it forever protects nothing, because a re-claim is
 * already allowed on it (see `DeliveryLedger.claim`).
 *
 * At most `$2` rows, by where they lie, for the table has no id. One claimed again meanwhile has moved
 * and is not there any more. `returning`, or a delete answers no rows through `PgExecutor` and the
 * sweep reports zero for ever.
 */
export const SQL_NOTIFY_DELIVERIES_PURGE = `
delete from x_notify_deliveries where at < $1 and ctid = any(array(
  select ctid from x_notify_deliveries where at < $1 order by at limit $2
))
returning 1
`;

export interface PostgresDeliveryLedgerOptions {
  readonly executor: PgExecutor;
  /**
   * How long a settled claim is kept. Defaults to `DEFAULT_DELIVERY_WINDOW_MS`.
   *
   * NEVER SHORTER THAN YOUR IDEMPOTENCY WINDOW, and this is the one dangerous direction: a job
   * replayed inside the idempotency window, against a delivery claim that has already been
   * purged, claims cleanly and sends the notification a second time. `postgresDeliveryLedger({
   * executor, windowMs: idempotency.windowMs })` makes that impossible by construction rather
   * than by two defaults that happen to agree.
   */
  readonly windowMs?: number | undefined;
  /** How long a `sending` row is held. Defaults to `DEFAULT_DELIVERY_RECLAIM_MS`; longer than your slowest send. */
  readonly reclaimAfterMs?: number | undefined;
}

/** 24 hours — the same default `postgresIdempotencyStore` carries, for the reason above. */
export const DEFAULT_DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The Postgres ledger's own wider type. `purgeExpired` is HERE and not on `DeliveryLedger`
 * because a heap map bounded by process life has nothing to delete, and adding a method to the
 * seam every implementation must satisfy is a breaking change for an app that wrote its own.
 * Exactly the shape `PostgresIdempotencyStore` already has.
 */
export interface PostgresDeliveryLedger extends DeliveryLedger {
  readonly windowMs: number;
  purgeExpired(nowMs: number): Promise<number>;
}

export function postgresDeliveryLedger(
  options: PostgresDeliveryLedgerOptions,
): PostgresDeliveryLedger {
  const { executor } = options;
  const windowMs = finiteCount(
    'postgresDeliveryLedger',
    'windowMs',
    options.windowMs ?? DEFAULT_DELIVERY_WINDOW_MS,
    1,
  );
  const reclaimAfterMs = finiteCount(
    'postgresDeliveryLedger',
    'reclaimAfterMs',
    options.reclaimAfterMs ?? DEFAULT_DELIVERY_RECLAIM_MS,
    1,
  );
  /** The org's own row, by its id; null where the claim names none. */
  const ownOf = ({ tenant, notifier, key, channel, recipient }: DeliveryClaim): string | null =>
    tenant === undefined ? null : ownIdOf(tenant, notifier, key, channel, recipient ?? '');

  const find = async (claim: DeliveryClaim): Promise<DeliveryRecord | undefined> => {
    const own = [claim.tenant ?? null, ownOf(claim)];
    const [row] = await executor.query<DeliveryRow>(SQL_NOTIFY_FIND, [...argsOf(claim), ...own]);
    // As the app said it, wherever it is kept.
    return row === undefined
      ? undefined
      : { ...toRecord(row), key: claim.key, channel: claim.channel };
  };
  return {
    windowMs,
    async purgeExpired(nowMs) {
      // The JOB's clock, not the server's, and the same rule `x_rate_limit`'s target states: `at`
      // is written by whichever process took the delivery, so a cutoff computed from `now()` in
      // Postgres measures the offset between two clocks instead of the age of the row.
      const before = new Date(finiteCount('purgeExpired', 'nowMs', nowMs, 0) - windowMs);
      return purgeInBatches(
        async (limit) =>
          (await executor.query(SQL_NOTIFY_DELIVERIES_PURGE, [before, limit])).length,
      );
    },
    async claim(claim, at) {
      const claimId = uuidV7();
      const { tenant, key, channel: name } = claim;
      const apart = tenant === undefined ? null : placeApart(tenant, { key, name }).name;
      const reclaimBefore = new Date(at.getTime() - reclaimAfterMs);
      const own = [tenant ?? null, apart, ownOf(claim)];
      const values = [...argsOf(claim), at, claimId, reclaimBefore, ...own];
      for (let look = 0; look < MAX_LOOKS; look += 1) {
        const [taken] = await executor.query<{ orgless: boolean }>(SQL_NOTIFY_CLAIM, values);
        if (taken !== undefined) return { outcome: 'owned', claimId, orgless: taken.orgless };
        // Two statements, and safe as two: `sent` never moves, and any other answer only retries.
        const found = await find(claim);
        if (found?.status === 'sent') return { outcome: 'sent' };
        const left = found === undefined ? -1 : found.at.getTime() - reclaimBefore.getTime();
        if (found?.status === 'sending' && left >= 0)
          return { outcome: 'held', retryAfterMs: left };
      }
      return { outcome: 'held', retryAfterMs: reclaimAfterMs };
    },
    async settle(claim, status, at, claimId) {
      const own = [claim.tenant ?? null, ownOf(claim)];
      const values = [...argsOf(claim), status, at, claimId, ...own];
      const rows = await executor.query<{ key: string }>(SQL_NOTIFY_SETTLE, values);
      return rows.length > 0;
    },
    find,
  };
}

/**
 * A status column this package did not write — a hand-edited row, or a column an older version
 * wrote — reads as `failed` rather than being cast through. Casting would let an unknown string
 * flow out as a `DeliveryStatus` the type says it cannot be; `failed` is the safe reading, because
 * only `sent` suppresses a resend and nothing else may be allowed to imply it.
 */
const toRecord = (row: DeliveryRow): DeliveryRecord => ({
  notifier: row.notifier,
  key: row.key,
  recipient: row.recipient,
  channel: row.channel,
  status: (isDeliveryStatus(row.status) ? row.status : 'failed') satisfies DeliveryStatus,
  attempts: row.attempts,
  at: row.at instanceof Date ? row.at : new Date(row.at),
  ...(typeof row.tenant_id === 'string' ? { tenant: row.tenant_id } : {}),
});
