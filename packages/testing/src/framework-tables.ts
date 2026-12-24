// Which of the framework's own tables a statement read or changed somebody's rows of. No entity
// declares one, so nothing seeds them and no repository attributes a read of them: they are told
// from the SQL, for the tenant proof to judge or to say it could not (`tenant-users.ts`).

import { statementTables } from '@ultimat3/db';

/** `@ultimat3/db`'s `FRAMEWORK_TABLE_PREFIX`, which its barrel does not export. */
const PREFIX = 'x_';

/**
 * Rows that are nobody's: counters, locks and ledgers keyed by a call, a window or a process, and
 * the clients an authorization server registers for everyone. A read of one shows no person's data.
 * A table missing here is only ever reported as not judged, never as clean.
 */
const NOBODYS: ReadonlySet<string> = new Set([
  'x_auth_lockouts',
  'x_idempotency',
  'x_job_counters',
  'x_job_leases',
  'x_job_pauses',
  'x_job_workers',
  'x_meter',
  'x_meter_key',
  'x_migrations',
  'x_notify_deliveries',
  'x_notify_digests',
  'x_oauth_clients',
  'x_rate_limit',
  'x_scheduler_leader',
  'x_scheduler_state',
  'x_totp_steps',
]);

const INSERTED = /\binsert\s+into\s+(?:"?\w+"?\.)?"?(\w+)"?/gi;

/**
 * Every framework table holding somebody's rows that `text` reads, updates or deletes from. One it
 * inserts into is left out: a row the call itself writes is no other tenant's.
 */
export function frameworkTablesIn(text: string): readonly string[] {
  if (!text.toLowerCase().includes(PREFIX)) return [];
  const inserted = new Set([...text.matchAll(INSERTED)].map((match) => match[1]?.toLowerCase()));
  return [...new Set(statementTables(text))].filter(
    (name) => name.startsWith(PREFIX) && !NOBODYS.has(name) && !inserted.has(name),
  );
}
