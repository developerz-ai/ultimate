// Single responsibility: the framework's one writer of a transaction-local setting. Every
// `set_config` the framework sends is this file's: parameter-bound and local, so a value ends with
// the transaction that set it and a pooled connection hands the next caller nothing. One is not
// local, `withoutTimeouts`, for what no transaction may hold.

import type { DbClient, DbConnection } from './client';
import { CROSS_TENANT_SETTING, TENANT_SETTING } from './row-security';
import { join, literal, raw, type SqlFragment, sql } from './sql';
import { sentAs } from './statement-shown';

/** A setting's name and its value, both text — what `set_config` takes. */
export type LocalSettings = Readonly<Record<string, string>>;

/**
 * `select set_config($1, $2, true)` per setting, on `tx`. `true` is "local": the value lives until
 * the transaction ends, which is the only lifetime safe behind a transaction-mode pooler. Never
 * `set`/`set local` text: those take no parameters, so a value would have to be spliced in.
 */
export async function setLocal(tx: DbClient, settings: LocalSettings): Promise<void> {
  for (const [name, value] of Object.entries(settings)) {
    await tx.execute(sql`select set_config(${name}, ${value}, true)`);
  }
}

/** The last is Postgres 17's. */
const BOUNDS = "name in ('statement_timeout', 'lock_timeout', 'transaction_timeout')";

/**
 * `fn` on a pinned `session` nothing bounds: `create index concurrently` takes as long as its table is
 * large, waits by a lock for every transaction older than itself, a dump too, and no transaction may
 * hold it. What the session had is back before the pin is let go, a value of its own `SET` among it.
 * Of `statement_timeout` each is a statement of its own, which the pin's sweep reads (`pin-statement.ts`).
 */
export async function withoutTimeouts<T>(session: DbClient, fn: () => Promise<T>): Promise<T> {
  const had = await session.query<{ readonly name: string; readonly setting: string }>(
    raw(`select name, setting from pg_settings where ${BOUNDS}`),
  );
  await session.execute(raw("select set_config('statement_timeout', '0', false)"));
  try {
    await session.execute(
      raw(`select set_config(name, '0', false) from pg_settings where ${BOUNDS}`),
    );
    return await fn();
  } finally {
    for (const { name, setting } of had) {
      const back = `select set_config(${literal(name).text}, ${literal(setting).text}, false)`;
      // Not put back, on a connection that stays, it is the next borrower's: so the connection goes.
      await session
        .execute(raw(back))
        .catch(() => session.execute(raw('select pg_terminate_backend(pg_backend_pid())')))
        .catch(() => undefined);
    }
  }
}

interface SettingRow {
  readonly value: string | null;
}

/**
 * What each named setting reads as now, on `tx`, for a caller that must put it back. An unset custom
 * setting (`x.tenant` before anything set it) reads `''`, which `set_config` restores to the same
 * "unset" every policy reads through `nullif(…, '')`.
 */
export async function readLocal(tx: DbClient, names: readonly string[]): Promise<LocalSettings> {
  const prior = new Map<string, string>();
  for (const name of names) {
    const row = await tx.one<SettingRow>(sql`select current_setting(${name}, true) as value`);
    prior.set(name, row?.value ?? '');
  }
  return Object.fromEntries(prior);
}

/**
 * The only settings ever spliced: row security's own, whose values (an org id, `on`) its owner
 * chose to let the server's statement log see (#1473). Any other name a provider sets — a token,
 * a server parameter a pin tracks — is bound in its own statement, as before.
 */
const SPLICED_NAMES: ReadonlySet<string> = new Set([TENANT_SETTING, CROSS_TENANT_SETTING]);
/** A value spliced as text: a uuid, a number, `on`. Anything else is bound in its own statement. */
const SPLICED_VALUE = /^[A-Za-z0-9_.:-]{0,128}$/;

/**
 * `BEGIN; select set_config('x.tenant', '…', true)` when `connection` sends a batch in one round
 * trip and every setting passes the screens above, else `undefined`. The screen comes first and
 * `literal()` quotes after it: a value outside it is never spliced, it goes bound through `setLocal`.
 */
export function beginBatch(
  connection: DbClient,
  begin: string,
  settings: LocalSettings,
): string | undefined {
  if ((connection as Partial<DbConnection>).simpleBatches !== true) return undefined;
  const pairs = Object.entries(settings);
  if (pairs.length === 0) return undefined;
  const screened = pairs.every(
    ([name, value]) => SPLICED_NAMES.has(name) && SPLICED_VALUE.test(value),
  );
  if (!screened) return undefined;
  const calls = pairs.map(
    ([name, value]) => sql`set_config(${literal(name)}, ${literal(value)}, true)`,
  );
  return sql`${raw(begin)}; select ${join(calls)}`.text;
}

/** Every setting in one `select`, bound: `$1..$n`. Not for none, which is no statement. */
export function settingsSql(settings: LocalSettings): SqlFragment {
  const calls = Object.entries(settings).map(
    ([name, value]) => sql`set_config(${name}, ${value}, true)`,
  );
  return sql`select ${join(calls)}`;
}

/**
 * Open a transaction with `begin` and its settings: one message when `beginBatch` allows it, else
 * the BEGIN and one bound `set_config` per setting. A batch whose second half fails leaves the
 * transaction aborted, which the caller's ROLLBACK ends like any failed statement inside it.
 */
export async function beginWith(
  connection: DbClient,
  begin: string,
  settings: LocalSettings | undefined,
): Promise<void> {
  const batch = settings === undefined ? undefined : beginBatch(connection, begin, settings);
  if (batch === undefined || settings === undefined) {
    await connection.execute(raw(begin));
    if (settings !== undefined) await setLocal(connection, settings);
    return;
  }
  // The spliced values go on the wire only: spans, events and error excerpts read the bound twin.
  await connection.execute(sentAs(raw(batch), sql`${raw(begin)}; ${settingsSql(settings)}`));
}
