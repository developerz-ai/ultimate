// The boot's opt-in audit purge. Store-specific SQL stays out of the shared job.

import type { AppConfig, PgExecutor } from '@ultimat3/core';
import { finiteCount } from '@ultimat3/core';
import type { PurgeTarget } from '@ultimat3/jobs';
import { countedBatch, purgeBatching, purgeInBatches } from '@ultimat3/jobs/adapter';
import { ADMIN_AUDIT_RETENTION_INDEX } from './audit-retention-index';
import { ADMIN_AUDIT_TABLE } from './audit-schema';

/** Called before the boot installs an opted-in retention target, never on a plain upgrade. */
export { prepareAdminAuditRetention } from './audit-retention-index';

/** @deprecated Gone in the next major: `prepareAdminAuditRetention` builds it, a large table's beside its writes. */
export const SQL_ADMIN_AUDIT_RETENTION_INDEX =
  'create index if not exists x_admin_audit_retention_idx on x_admin_audit (actor_class, at, id)';

// Each class can seek in the retention index. A batch takes the oldest eligible rows across
// classes, locking at most one batch per class so concurrent passes can skip contested rows.
// While the index is being built it is INVALID and read by nothing: a batch then would read the whole
// trail, fifty times a pass, so it takes none.
const SQL_PURGE = `
with ready as materialized (
  select not exists (select 1 from pg_index
                      where indexrelid = to_regclass('${ADMIN_AUDIT_RETENTION_INDEX}') and not indisvalid) as yes
), human as materialized (
  select id, at from x_admin_audit where (select yes from ready) and actor_class = 'human' and at < $1::timestamptz
  order by at, id limit $4 for update skip locked
), machine as materialized (
  select id, at from x_admin_audit where (select yes from ready) and actor_class = 'machine' and at < $2::timestamptz
  order by at, id limit $4 for update skip locked
), unclassified as materialized (
  select id, at from x_admin_audit where (select yes from ready) and actor_class is null and at < $3::timestamptz
  order by at, id limit $4 for update skip locked
), candidates as (
  select id, at from human union all select id, at from machine union all select id, at from unclassified
), deleted as (
  delete from x_admin_audit where id in (select id from candidates order by at, id limit $4)
  returning 1
)
select count(*)::int as removed from deleted`;

// Postgres cannot represent instants before Julian day zero. A cutoff there cannot expire a row.
const PG_MIN_EPOCH_MS = -210_866_803_200_000;
const SUBJECT = 'adminAuditPurgeTarget';

function windowOf(key: string, value: number | undefined): number | undefined {
  return value === undefined ? undefined : finiteCount(SUBJECT, key, value, 1);
}

function cutoff(nowMs: number, windowMs: number | undefined): string | null {
  if (windowMs === undefined) return null;
  const at = nowMs - windowMs;
  if (!Number.isSafeInteger(at) || at <= PG_MIN_EPOCH_MS) return null;
  const date = new Date(at);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year)) return null;
  // PostgreSQL spells astronomical year zero as 1 BC, and does not accept signed ISO years.
  const iso = date.toISOString();
  if (year > 0 && year <= 9999) return iso;
  const timestamp = iso.slice(iso.indexOf('T') - 6, -1).replace('T', ' ');
  return `${String(year > 0 ? year : 1 - year).padStart(4, '0')}${timestamp}+00${year > 0 ? '' : ' BC'}`;
}

export function adminAuditPurgeTarget(
  executor: PgExecutor,
  policy: NonNullable<AppConfig['admin']>,
): PurgeTarget | undefined {
  const shared = windowOf('auditRetentionMs', policy.auditRetentionMs);
  const human = windowOf('humanAuditRetentionMs', policy.humanAuditRetentionMs) ?? shared;
  const machine = windowOf('machineAuditRetentionMs', policy.machineAuditRetentionMs) ?? shared;
  if (human === undefined && machine === undefined && shared === undefined) return undefined;
  const bounds = purgeBatching(SUBJECT, {});
  return {
    name: ADMIN_AUDIT_TABLE,
    async purgeExpired(nowMs) {
      const cutoffs = [cutoff(nowMs, human), cutoff(nowMs, machine), cutoff(nowMs, shared)];
      if (cutoffs.every((at) => at === null)) return 0;
      return purgeInBatches(countedBatch(executor, SQL_PURGE, cutoffs), bounds);
    },
  };
}
