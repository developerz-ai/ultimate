// Single responsibility: with row security on, no statement that may reach a guarded table goes
// to the database outside a transaction that carries the tenant. A statement sent bare — a raw
// `sql`, a report, a repository read — is wrapped in one: BEGIN with the tenant's `set_config`, the
// statement, COMMIT. One `reachesRowSecurity` proves reads nothing guarded goes as it came.

import { statementAttribution } from './attribution';
import type { DbClient } from './client';
import { isPlainRead } from './replica-route';
import { CROSS_TENANT_SETTING, TENANT_SETTING } from './row-security';
import { type RowSecurityReach, reachesRowSecurity } from './row-security-reach';
import type { SqlFragment } from './sql';
import { statementVerb } from './statement-shape';
import { currentTx, withTransaction } from './transaction';
import { transactionSettings } from './transaction-settings';

/**
 * A statement that may create a temporary relation: anything but a plain read that names `temp`,
 * `temporary` or `pg_temp` anywhere in its raw text, a `do` block's body or a dynamic string
 * included (`create temp view`, `create view "pg_temp".x`, `select … into temp t`,
 * `do $$ … execute 'create temp table …' $$`). Read wide on purpose: a false match only frames.
 */
const MAY_CREATE_TEMPORARY = /\b(?:temp|temporary|pg_temp)\b/i;

/**
 * The only settings a skipped framing loses that it may lose: row security's own, which a read of
 * open tables never consults. Any other setting a provider adds (`search_path`, …) can change what
 * a bare read answers, so a statement is framed whenever the provider sets one.
 */
const ROW_SECURITY_SETTINGS: ReadonlySet<string> = new Set([TENANT_SETTING, CROSS_TENANT_SETTING]);

const SENDS: ReadonlySet<PropertyKey> = new Set(['query', 'one', 'execute']);

/**
 * A transaction's own control statements, sent by `withTransaction` on a client it could not pin
 * (a non-reservable one sends BEGIN through this very proxy): wrapping those would nest a second
 * transaction around the first one's BEGIN.
 */
const CONTROL: ReadonlySet<string> = new Set([
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'release',
]);

/**
 * `inner`, every other member untouched (`close`, `listen`, `profile`, `reserve`), with its three
 * sends wrapped. The accepted cost — a transaction per bare statement — is paid only when the
 * provider has a tenant to set; with none the statement goes as it came and the policy, reading an
 * unset tenant, answers no rows. A statement already inside a transaction is that transaction's.
 * Every bare statement is framed: `rowSecureClientWithReach` is the one that skips some.
 */
export function rowSecureClient<C extends DbClient>(inner: C): C {
  return rowSecureClientWithReach(inner, () => undefined);
}

/**
 * `rowSecureClient`, judging each bare statement against `reach()` — the catalog reading now
 * (`watchRowSecurityReach`'s `current`): a plain read of tables carrying no row security goes as
 * it came. A reading of `undefined` frames every one. Its own name, so `clients.map(rowSecureClient)`
 * never hands an index in as a reading.
 */
export function rowSecureClientWithReach<C extends DbClient>(
  inner: C,
  reach: () => RowSecurityReach | undefined,
): C {
  // A temporary relation shadows a public name in its session, and none is announced: once one is
  // created through this client, the catalog reading is never trusted again by it.
  let temporary = false;
  const wrapped = <T>(text: string, send: (client: DbClient) => Promise<T>): Promise<T> => {
    if (!temporary && MAY_CREATE_TEMPORARY.test(text) && !isPlainRead(text)) temporary = true;
    if (currentTx() !== undefined) return send(inner);
    const settings = transactionSettings();
    if (settings === undefined) return send(inner);
    if (CONTROL.has(statementVerb(text))) return send(inner);
    // Only a statement the typed repository compiled (it carries the entity and operation, see
    // `attribution.ts`) may skip: raw `sql` is framed always, whatever it reads or calls.
    const generated = statementAttribution() !== undefined;
    const onlyRowSecurity = Object.keys(settings).every((name) => ROW_SECURITY_SETTINGS.has(name));
    const judged = generated && onlyRowSecurity && !temporary ? reach() : undefined;
    if (!reachesRowSecurity(text, judged)) return send(inner);
    // `client: inner`, never this proxy: the BEGIN must pin a connection of the real pool. A plain
    // read is `READ ONLY`, so it does not mark a `withReplicaReads` scope as having written.
    return withTransaction((tx) => send(tx), { client: inner, readOnly: isPlainRead(text) });
  };
  const sends: DbClient = {
    query: <T>(fragment: SqlFragment) =>
      wrapped(fragment.text, (client) => client.query<T>(fragment)),
    one: <T>(fragment: SqlFragment) => wrapped(fragment.text, (client) => client.one<T>(fragment)),
    execute: (fragment: SqlFragment) =>
      wrapped(fragment.text, (client) => client.execute(fragment)),
  };
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (SENDS.has(property)) return Reflect.get(sends, property);
      return Reflect.get(target, property, receiver);
    },
  });
}
