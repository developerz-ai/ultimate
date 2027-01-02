// Single responsibility: with row security on, no statement that may reach a guarded table goes
// to the database outside a transaction that carries the tenant. A statement sent bare — a raw
// `sql`, a report, a repository read — is wrapped in one: BEGIN with the tenant's `set_config`, the
// statement, COMMIT. One `reachesRowSecurity` proves reads nothing guarded goes as it came.

import { logger } from '@ultimat3/core';
import { statementAttribution } from './attribution';
import { type DbClient, type DbConnection, isReservable } from './client';
import type { LocalSettings } from './local-settings';
import type { FramedReads } from './prepared-reads';
import { isPlainRead } from './replica-route';
import { CROSS_TENANT_SETTING, TENANT_SETTING } from './row-security';
import { callsIn, changesSession, oncePerText } from './row-security-calls';
import { type RowSecurityReach, reachesRowSecurity } from './row-security-reach';
import type { SqlFragment } from './sql';
import { stripSqlNoiseKeepingIdentifiers } from './sql-noise';
import { statementVerb } from './statement-shape';
import { currentTx, withTransaction } from './transaction';
import { transactionSettings } from './transaction-settings';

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

/** Words that may name a temporary relation, in a `do` body or a dynamic string too. */
const MAY_CREATE_TEMPORARY = /\b(?:temp|temporary|pg_temp)\b/i;

/**
 * Verbs that read or write rows, or maintain them, and create nothing a name resolves to: a
 * `refresh` runs its view's query as a security-restricted operation, where Postgres refuses a
 * temporary relation. Any other (`call`, `do`, `set`, `reset`, DDL) may change a session.
 */
const DATA_VERBS: ReadonlySet<string> = new Set([
  'select',
  'insert',
  'update',
  'delete',
  'merge',
  'with',
  'values',
  'table',
  'copy',
  'truncate',
  'lock',
  'notify',
  'refresh',
  'analyze',
  'vacuum',
]);

/** `set local …`: gone with the transaction it is sent in, so no later bare read sees it. */
const SET_LOCAL = /^\s*set\s+local\s/i;

/** The framework's own statements in a transaction: settings local to it, and their reading. */
const OWN_STATEMENTS: ReadonlySet<string> = new Set([
  'select set_config($1, $2, true)',
  'select current_setting($1, true) as value',
]);

const NOT_ASCII = /[^\t\n\r -~]/;

/** Distinct function names one client keeps to judge against the reading: an app calls far fewer. */
const MAX_CALLED = 256;

/** What the words of a statement say, whoever sends it. */
interface Said {
  /** What in it may change how its session resolves a name, in words safe to log. */
  readonly change?: string;
  /** Every function it calls. */
  readonly called: readonly string[];
  /** The first of them that is off the session-inert list. */
  readonly unknown?: string;
}

const SAYS_NOTHING: Said = { called: [] };

const whatItSays = oncePerText((text): Said => {
  if (MAY_CREATE_TEMPORARY.test(text)) return { change: 'a temporary relation', called: [] };
  const verb = statementVerb(text);
  if (CONTROL.has(verb) || OWN_STATEMENTS.has(text)) return SAYS_NOTHING;
  if (!DATA_VERBS.has(verb)) {
    return SET_LOCAL.test(text) ? SAYS_NOTHING : { change: `a ${verb} statement`, called: [] };
  }
  const scanned = stripSqlNoiseKeepingIdentifiers(text);
  if (NOT_ASCII.test(scanned)) return { change: 'a name outside ASCII', called: [] };
  const calls = callsIn(scanned);
  const called = [...new Set(calls.map((call) => call.name))];
  const unknown = calls.find(changesSession);
  return unknown === undefined ? { called } : { called, unknown: unknown.name };
});

/**
 * What in `text` may leave its session resolving a name differently (a temporary relation, a
 * `search_path`), in words safe to log, or `undefined`: any statement naming `temp`, `temporary` or
 * `pg_temp`; any verb but a row read or write or a `set local`; in raw `sql`, any call off the
 * session-inert list (`row-security-calls.ts`), since an app function, a `call` or a `do` block runs
 * DDL it need not spell. A listed name it calls goes into `called`: an app overload of it
 * (`lower(integer)`) is judged against the reading. A trigger a write fires is not read: the one way
 * left, deny-only (the policy answers no row).
 */
function sessionChangeIn(text: string, called: Set<string>): string | undefined {
  const said = whatItSays(text);
  if (said.change !== undefined) return said.change;
  for (const name of said.called) called.add(name);
  // The repository compiles only built-ins it chose (`pg_advisory_xact_lock`, `now`, …). Asked on
  // every send: the same text may be raw `sql` the next time.
  if (statementAttribution() !== undefined || said.unknown === undefined) return undefined;
  return `${said.unknown}()`;
}

/**
 * The only settings a skipped framing loses that it may lose: row security's own, which a read of
 * open tables never consults. Any other setting a provider adds (`search_path`, …) can change what
 * a bare read answers, so a statement is framed whenever the provider sets one.
 */
const ROW_SECURITY_SETTINGS: ReadonlySet<string> = new Set([TENANT_SETTING, CROSS_TENANT_SETTING]);

const SENDS: ReadonlySet<PropertyKey> = new Set(['query', 'one', 'execute']);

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
  // A temporary relation shadows a public name in its session, and none is announced: once a
  // statement that may create one goes through this client or a connection it reserved, bare or
  // in a transaction, the catalog reading is never trusted again by it.
  let temporary = false;
  // Every function name a statement through it called, and the reading they were last checked
  // against: a name the app defined too (an overload) turns the skipping off as well.
  const called = new Set<string>();
  let checked: { reading: RowSecurityReach; size: number } | undefined;
  // Said once, at the first statement that does it: from here on every bare read costs a transaction
  // of its own, and the answers stay right, so nothing else would show it.
  const endSkipping = (cause: string): void => {
    temporary = true;
    logger.info('db.row_security_skip_ended', { cause });
  };
  const observe = (text: string): void => {
    if (temporary) return;
    // Past the cap (an alias with a column list reads as a call: `from plans p1(id)`) the names
    // are not kept, and none forgotten may vouch: the skipping is off for good.
    const cause = sessionChangeIn(text, called);
    if (cause !== undefined) endSkipping(cause);
    else if (called.size > MAX_CALLED) endSkipping(`more than ${MAX_CALLED} names called`);
  };
  const trusted = (reading: RowSecurityReach | undefined): RowSecurityReach | undefined => {
    if (reading === undefined || temporary) return undefined;
    if (checked?.reading === reading && checked.size === called.size) return reading;
    for (const name of called) {
      if (reading.guarded.has(name)) {
        endSkipping(`${name}(), which the app defines too`);
        return undefined;
      }
    }
    checked = { reading, size: called.size };
    return reading;
  };
  const { readFramed } = inner as Partial<FramedReads>; // `postgresClient` has it, PGlite not.
  /** `inOneFlush` gets the settings and the usual three messages, for a client that can do better. */
  const wrapped = <T>(
    text: string,
    send: (client: DbClient) => Promise<T>,
    inOneFlush?: (settings: LocalSettings, inThree: () => Promise<T>) => Promise<T>,
  ): Promise<T> => {
    observe(text);
    if (currentTx() !== undefined) return send(inner);
    const settings = transactionSettings();
    if (settings === undefined) return send(inner);
    if (CONTROL.has(statementVerb(text))) return send(inner);
    // Only a statement the typed repository compiled (it carries the entity and operation, see
    // `attribution.ts`) may skip: raw `sql` is framed always, whatever it reads or calls.
    const generated = statementAttribution() !== undefined;
    const onlyRowSecurity = Object.keys(settings).every((name) => ROW_SECURITY_SETTINGS.has(name));
    const judged = generated && onlyRowSecurity ? trusted(reach()) : undefined;
    if (!reachesRowSecurity(text, judged)) return send(inner);
    // `client: inner`, never this proxy: the BEGIN must pin a connection of the real pool. A plain
    // read is `READ ONLY`, so it does not mark a `withReplicaReads` scope as having written.
    const readOnly = isPlainRead(text);
    const inThree = () => withTransaction((tx) => send(tx), { client: inner, readOnly });
    return readOnly && onlyRowSecurity && inOneFlush !== undefined
      ? inOneFlush(settings, inThree)
      : inThree();
  };
  const read = <T>(fragment: SqlFragment): Promise<readonly T[]> =>
    wrapped(
      fragment.text,
      (client) => client.query<T>(fragment),
      readFramed && ((settings, inThree) => readFramed<T>(settings, fragment, inThree)),
    );
  const sends: DbClient = {
    query: read,
    one: async <T>(fragment: SqlFragment) =>
      readFramed === undefined
        ? wrapped(fragment.text, (client) => client.one<T>(fragment))
        : ((await read<T>(fragment))[0] ?? null),
    execute: (fragment: SqlFragment) =>
      wrapped(fragment.text, (client) => client.execute(fragment)),
  };
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (SENDS.has(property)) return Reflect.get(sends, property);
      if (property === 'reserve' && isReservable(target)) {
        // A transaction's pinned connection: its sends are seen too, then sent as they came.
        return async (): Promise<DbConnection> => observed(await target.reserve(), observe);
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/**
 * `connection` itself, its three sends now shown to `observe` first. The same object, never a
 * stand-in: the client that reserved it knows a transaction's statements by the connection's
 * identity (PGlite's one session lets only its own pin past the turn queue), so a proxy in its place
 * left every statement the app sent through the client inside that transaction waiting forever.
 */
function observed(connection: DbConnection, observe: (text: string) => void): DbConnection {
  const { query, one, execute } = connection;
  return Object.assign(connection, {
    query: <T>(fragment: SqlFragment) => {
      observe(fragment.text);
      return query.call(connection, fragment) as Promise<readonly T[]>;
    },
    one: <T>(fragment: SqlFragment) => {
      observe(fragment.text);
      return one.call(connection, fragment) as Promise<T | null>;
    },
    execute: (fragment: SqlFragment) => {
      observe(fragment.text);
      return execute.call(connection, fragment);
    },
  });
}
