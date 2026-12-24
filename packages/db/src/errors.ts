// The database layer's stable error codes. Every factory produces the exact command that
// fixes the situation — `X_DB_DRIFT` is the flagship and its rendering is byte-for-byte
// pinned by the framework contract, so change its strings only with the contract.

import type { ErrorRetry } from '@ultimat3/core';
import {
  describeValue,
  registerErrorCodes,
  registerErrorRetry,
  renderThrowable,
  stringField,
  UltimateError,
} from '@ultimat3/core';
import { embeddedDev } from './migrate-dev-fix';
import { IDLE_IN_TRANSACTION_FIX, poolerOptionsRefusedFix } from './pooler-fix';
import { type DbSqlStateCode, SQLSTATE, sqlState, sqlStateCode } from './sqlstate';

/**
 * Codes this package declares and owns. `X_DB_DRIFT` is db's: it is a statement about migrations
 * against a schema, and `@ultimat3/entity` — which imports db — only throws it.
 */
export const DB_OWNED_ERROR_CODES = [
  'X_DB_UNAVAILABLE',
  'X_DB_SCHEMA_STALE',
  'X_DB_STATEMENT_FAILED',
  'X_DB_UNIQUE_VIOLATION',
  'X_DB_FOREIGN_KEY_VIOLATION',
  'X_DB_SERIALIZATION_FAILURE',
  'X_DB_STATEMENT_TIMEOUT',
  'X_DB_LOCK_TIMEOUT',
  'X_DB_POOL_EXHAUSTED',
  'X_DB_DRAIN_TIMEOUT',
  'X_DB_DRIFT',
  'X_MIGRATION_CONFLICT',
  'X_MIGRATION_IRREVERSIBLE',
  'X_MIGRATION_DESTRUCTIVE',
  'X_MIGRATION_SNAPSHOT_MISSING',
  'X_MIGRATION_VIEW_DEPENDS',
  'X_MIGRATE_CONCURRENT',
  'X_SQL_UNSAFE',
  'X_BRANCH_EXISTS',
  'X_SCHEMA_DUMP_DRIFT',
  'X_DB_TRANSACTION_ABORTED',
  'X_DB_COMMIT_UNKNOWN',
  'X_DB_SIBLING_SCOPE_TIMEOUT',
  'X_APPEND_ONLY_TRIGGER_MISSING',
  'X_MIGRATION_APPEND_ONLY_BACKFILL',
  'X_MIGRATION_CONCURRENT_IN_TRANSACTION',
  'X_DB_TRANSACTION_CLOSED',
  'X_MIGRATION_ROLLING_UNSAFE',
  'X_DB_POOLER_OPTIONS_REFUSED',
  'X_DB_POOLER_SESSION_REQUIRED',
  'X_DB_STATEMENT_BOUND_LOST',
  'X_DB_STATEMENT_BOUND_INVALID',
  'X_MIGRATION_CONCURRENT_PARTITIONED',
  'X_DB_ROW_SECURITY_BYPASSED',
  'X_DB_ROW_SECURITY_DRIFT',
  'X_KEYSET_NULL_KEY',
  'X_MIGRATION_ROLLBACK_DESTRUCTIVE',
  'X_ENTITY_RETAIN_INVALID',
  'X_LIFECYCLE_TRIGGER_MISSING',
  'X_MIGRATION_PARTITION_CHANGE',
  'X_MIGRATION_LOCK_HEAVY',
  'X_MIGRATION_FORKED',
  'X_DB_POOL_BELOW_CONCURRENCY',
] as const;

/**
 * `@ultimat3/core`'s. Never titled here, never registered here. `X_ENV_MISSING` is core's word for
 * "a variable this process was given is missing or invalid", and `DATABASE_POOL_MAX` is one — a
 * db-local code for it would be a second answer to a question core already answers.
 *
 * `X_INVARIANT` is core's own "the generic code, for checks that have no dedicated code yet"
 * (`assert()` in `core/src/assert.ts`), borrowed the same way `@ultimat3/money`'s `roundRatio`
 * borrows it: an argument a caller built wrong is not a fact about the ledger or the schema, so
 * none of the `X_MIGRATION_*` codes above describes one.
 */
export const DB_BORROWED_ERROR_CODES = [
  'X_NOT_IMPLEMENTED',
  'X_ENV_MISSING',
  'X_INVARIANT',
] as const;

/** Every code db can throw: the ones it owns plus the ones it borrows. */
export const DB_ERROR_CODES = [...DB_OWNED_ERROR_CODES, ...DB_BORROWED_ERROR_CODES] as const;

export type DbOwnedErrorCode = (typeof DB_OWNED_ERROR_CODES)[number];
export type DbErrorCode = (typeof DB_ERROR_CODES)[number];

export const DB_ERROR_TITLES: Readonly<Record<DbOwnedErrorCode, string>> = {
  X_DB_UNAVAILABLE: 'cannot reach the database',
  X_DB_SCHEMA_STALE: 'the statement names a table or column the database does not have',
  X_DB_STATEMENT_FAILED: 'the database refused the statement',
  X_DB_UNIQUE_VIOLATION: 'a unique constraint rejected the row',
  X_DB_FOREIGN_KEY_VIOLATION: 'a foreign key constraint rejected the row',
  X_DB_SERIALIZATION_FAILURE: 'the transaction lost a serialization race',
  X_DB_STATEMENT_TIMEOUT: 'the statement ran past its statement_timeout',
  X_DB_LOCK_TIMEOUT: 'the statement waited past its lock_timeout',
  X_DB_POOL_EXHAUSTED: 'no connection was available',
  X_DB_DRAIN_TIMEOUT: 'the pool did not drain inside its shutdown budget',
  X_DB_DRIFT: 'schema differs from migrations',
  X_MIGRATION_CONFLICT: 'the migration ledger disagrees with this build',
  X_MIGRATE_CONCURRENT: 'another migrator holds the migration lock',
  X_MIGRATION_IRREVERSIBLE: 'this migration cannot be reversed without data loss',
  X_MIGRATION_DESTRUCTIVE: 'this migration destroys data and does not say so',
  X_MIGRATION_SNAPSHOT_MISSING: 'the newest migration records no schema snapshot',
  X_MIGRATION_VIEW_DEPENDS: 'a view is compiled against a column this migration retypes',
  X_SQL_UNSAFE: 'SQL was built by string interpolation',
  X_BRANCH_EXISTS: 'that branch database already exists',
  X_SCHEMA_DUMP_DRIFT: 'the committed schema dump is not what the migrations produce',
  X_DB_TRANSACTION_ABORTED: 'the server rolled the transaction back',
  X_DB_COMMIT_UNKNOWN: 'the connection was lost while COMMIT was in flight',
  X_DB_SIBLING_SCOPE_TIMEOUT: 'a nested transaction scope waited too long for its sibling',
  X_APPEND_ONLY_TRIGGER_MISSING: 'an append-only table has lost its refusing trigger',
  X_MIGRATION_APPEND_ONLY_BACKFILL:
    'a NOT NULL column added to an append-only table needs a default',
  X_MIGRATION_CONCURRENT_IN_TRANSACTION:
    'a concurrent index statement is in a migration that runs inside a transaction',
  X_DB_TRANSACTION_CLOSED: 'statement on a finished transaction',
  X_MIGRATION_ROLLING_UNSAFE:
    'this drop or rename would break the pods still running the old release',
  X_DB_POOLER_OPTIONS_REFUSED:
    'the connection pooler refused the libpq options a pool connects with',
  X_DB_POOLER_SESSION_REQUIRED:
    'this role needs one backend per session, and a transaction pooler gives it none',
  X_DB_STATEMENT_BOUND_LOST: "the session's statement bound is not the role's",
  X_DB_STATEMENT_BOUND_INVALID:
    'a statement bound is not a whole positive number of ms under the role bound',
  X_MIGRATION_CONCURRENT_PARTITIONED: 'a concurrent index build names a partitioned table',
  X_DB_ROW_SECURITY_BYPASSED: 'row security is on and the serving role is exempt from it',
  X_DB_ROW_SECURITY_DRIFT: 'a tenant table and database.rowSecurity disagree about its policy',
  X_KEYSET_NULL_KEY: 'a keyset page holds a null in one of its sort keys',
  X_MIGRATION_ROLLBACK_DESTRUCTIVE:
    'a rollback would serve an older build over a destructive migration',
  X_ENTITY_RETAIN_INVALID:
    'entity({ retain }) has no window, sits beside appendOnly, or is on a partitioned table',
  X_LIFECYCLE_TRIGGER_MISSING:
    'a history or counter trigger the migrations created is missing from the database',
  X_MIGRATION_PARTITION_CHANGE: 'an existing table gained or lost entity({ partitionBy })',
  X_MIGRATION_LOCK_HEAVY: 'this migration holds a live table still for a full scan',
  X_MIGRATION_FORKED: 'two branches forked the migration chain',
  X_DB_POOL_BELOW_CONCURRENCY: 'worker pool smaller than its job concurrency plus reserve',
};

// Registered unconditionally, in one call, so a second package claiming one of db's codes fails
// loudly as X_ERROR_CODE_DUPLICATE at import instead of silently losing to whoever loaded first.
registerErrorCodes(
  Object.fromEntries(Object.entries(DB_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);

/**
 * May a client run this again? Unclassified means `terminal` — core fails closed — and until
 * 2026-08-23 this package classified nothing, so `X_DB_SERIALIZATION_FAILURE` reached every HTTP
 * client carrying `retry: "terminal"` while its own `fix:` line read
 * `withTransaction(fn, { retry: 3 })`. The document contradicted the instruction beside it.
 *
 * The rule, stated once: **retryable means the same call, made again, has a real chance of a
 * different answer, with no edit in between.** A resource that frees qualifies — a lock, a
 * connection, a serialization race, another migrator's advisory lock. A statement about the data or
 * about this deployment's configuration does not.
 *
 * **Only the exceptions are listed**, which is core's own `CORE_ERROR_RETRY` shape and not
 * `@ultimat3/scraping`'s exhaustive one, for a reason specific to this package: a REGISTERED
 * `terminal` is read by `@ultimat3/jobs` as "dead-letter on attempt 1"
 * (`retry-classification.ts`), where an unclassified code keeps the attempt count. Registering
 * `X_DB_UNAVAILABLE: 'terminal'` — defensible on the client side, since four of its six throw sites
 * are permanent config faults — would therefore dead-letter every in-flight job the moment Postgres
 * fails over, which is the opposite of what that code means to a worker. A code that means two
 * things to two readers stays unclassified until it is two codes.
 */
export const DB_ERROR_RETRY = {
  // The canonical try-again. Postgres aborted one of two transactions precisely SO one of them can
  // be re-run, and `withTransaction(fn, { retry })` is the framework's answer to it.
  X_DB_SERIALIZATION_FAILURE: 'retryable',
  // `55P03 lock_not_available` — `lock_timeout` fired while somebody else held the lock. The
  // blocker commits or rolls back and the lock is free; nothing about the statement was refused.
  X_DB_LOCK_TIMEOUT: 'retryable',
  // Both halves are "no connection RIGHT NOW": the server's `53300`/`53200` and this pool's own
  // acquire timeout. A slot frees when an in-flight unit of work finishes. Not `retry-after`, which
  // is the spelling for a responder that NAMED a time — nothing here carries `retryAfterSeconds`,
  // and inventing a number for `Retry-After` would be a guess presented as an answer.
  X_DB_POOL_EXHAUSTED: 'retryable',
  // Another migrator holds the advisory lock and will let it go when it finishes. This is the one
  // code here a deploy pipeline reads: a `ROLE=migrate` job that exits non-zero on it should come
  // back, which is what `backoffLimit` already does, and `terminal` said not to.
  X_MIGRATE_CONCURRENT: 'retryable',
} as const satisfies Readonly<Partial<Record<DbOwnedErrorCode, ErrorRetry>>>;

// `Partial`, so the table may be a SUBSET — but every key is still checked against the owned set, so
// a typo or a renamed code is a build error rather than a classification for a code nothing throws.
//
// Left to the fail-closed default, deliberately, each for its own reason:
//   X_DB_UNAVAILABLE            a connection failure — see the note above
//   X_DB_SCHEMA_STALE           `42P01`/`42703`: the migration is the fix, and no attempt runs it
//   X_DB_STATEMENT_FAILED       the server's verdict on the SQL; the same SQL gets the same verdict
//   X_DB_STATEMENT_TIMEOUT      `57014`, and this package's fix for it is "add the index": an edit.
//                               The queued-behind-a-lock case has its own code, above
//   X_DB_UNIQUE_VIOLATION       the same row, the same constraint, the same refusal
//   X_DB_FOREIGN_KEY_VIOLATION  the parent it names is still gone
//   X_DB_DRIFT, X_MIGRATION_*, X_SQL_UNSAFE, X_BRANCH_EXISTS
//                               author-time and deploy-time faults; every fix is a command or an edit
//
// The borrowed codes are absent for a different reason: `registerErrorRetry` refuses a code the
// framework owns, and `X_ENV_MISSING` / `X_INVARIANT` belong to core, which classifies its own.
registerErrorRetry(DB_ERROR_RETRY);

export interface DbErrorInit {
  readonly code: DbErrorCode;
  readonly cause: string;
  readonly fix: string;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  readonly sourceError?: unknown;
}

export class DbError extends UltimateError {
  override readonly name = 'DbError';
  /**
   * `code` is deliberately NOT re-declared here. `declare` cannot combine with `override`,
   * and a plain re-declaration would shadow the property `UltimateError`'s constructor
   * already assigned — under `useDefineForClassFields` that resets it to `undefined` at
   * runtime. Callers get the narrow type from `DbErrorInit` at the construction site,
   * which is where it matters.
   */

  constructor(init: DbErrorInit) {
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
      meta: init.meta,
      sourceError: init.sourceError,
    });
  }
}

export const dbUnavailable = (detail: string, sourceError?: unknown): DbError =>
  new DbError({
    code: 'X_DB_UNAVAILABLE',
    // The driver's own words ride along when there are any: `ECONNREFUSED 127.0.0.1:5432` is the
    // half of "cannot reach the database" an operator acts on, and it was dropped on the floor.
    cause: sourceError === undefined ? detail : `${detail}: ${renderThrowable(sourceError)}`,
    fix: 'DATABASE_URL=postgres://user@host:5432/database   # a reachable Postgres url — or unset DATABASE_URL, and `x dev` runs its embedded PGlite',
    sourceError,
  });

/**
 * No answer past the role's bound plus the grace (`pool-sweep.ts`), so the server's own bound had to
 * have answered and the path is dead. The same uncertainty as a connection closed mid-statement,
 * which is why the cause says it. `X_DB_UNAVAILABLE` is deliberately left out of `DB_ERROR_RETRY`
 * (unclassified, not terminal), so a job worker RE-RUNS the attempt: an autocommit write that landed
 * runs again. At least once, as every job is: the write must be idempotent or inside a transaction.
 */
export const statementUnanswered = (excerpt: string, boundMs: number): DbError =>
  dbUnavailable(
    `no answer within ${boundMs}ms to: ${excerpt} — past the statement bound, so the path is dead and this pool is replaced; if this was an autocommit write it may have landed`,
  );

/**
 * One `fix:` per classified SQLSTATE, written once. Every one names a command that exists or an
 * edit the reader can make — a `23505` telling an operator the database is unreachable is the
 * failure this table exists to end.
 *
 * `X_DB_UNIQUE_VIOLATION`'s and `X_DB_FOREIGN_KEY_VIOLATION`'s take the constraint the server
 * named, so the fix points at the one index or key that refused the row rather than at the idea
 * of one; `driverError` substitutes the placeholder when the driver reported none.
 */
const SQLSTATE_FIXES = Object.freeze<Record<DbSqlStateCode, string>>({
  X_DB_SCHEMA_STALE:
    'x db gen "<what changed>" && x db migrate   # the entity is ahead of the schema; ' +
    'if the migration already exists, only the migrate half is due',
  X_DB_UNIQUE_VIOLATION:
    'upsertAll(rows, { onConflict: [...] }) over the columns {constraint} covers — ' +
    'or catch X_DB_UNIQUE_VIOLATION and answer 409, which is what a raced signup is',
  X_DB_FOREIGN_KEY_VIOLATION:
    'insert the row {constraint} points at first, in the same withTransaction(...) — ' +
    "or drop the write, because the parent it names is gone or is not this tenant's",
  X_DB_SERIALIZATION_FAILURE:
    'withTransaction(fn, { retry: 3 })   # fn re-runs from the top, so it must be idempotent',
  X_DB_STATEMENT_TIMEOUT:
    'add the index this statement needs to the entity (indexes: [...]), then: x db gen "add index"',
  X_DB_LOCK_TIMEOUT:
    "x db diagnostics --json | jq '.data.blockers.rows[] | {pid, blockedBy, blockerState}'" +
    '   # end the blockedBy session or wait for it, then re-run the statement',
  X_DB_POOL_EXHAUSTED:
    'set DATABASE_POOL_MAX below max_connections / replicas (per-role default: POOL_PROFILES), ' +
    'or cut the replica count — and on a worker at least jobs.concurrency + 3 (its announce, ' +
    'heartbeat and outbox claim), or lower jobs.concurrency in app.config.ts',
});

/** Substituted into a fix when the driver named no constraint — `{constraint}`'s stand-in. */
const UNNAMED_CONSTRAINT = 'the constraint named in cause';

/**
 * Every driver failure, typed by what the server actually said. The SQLSTATE has always been on
 * the error — `isLedgerMissing` proved the read worked — and nothing exposed it, so a `23505`
 * unique violation, a `40001` serialization failure and a `57014` timeout all reached the caller
 * as `X_DB_UNAVAILABLE`, whose fix is a reachable DATABASE_URL. Two clicks
 * racing a signup paged on-call for an outage that never happened.
 *
 * `X_DB_UNAVAILABLE` stays the answer for everything the table does not classify, including every
 * failure that never reached a server: that code's meaning is unchanged, its fix is finally only
 * given where it is true, and a new SQLSTATE arrives as a new row here rather than as a new
 * `catch` at a call site.
 */
export const driverError = (statement: string, sourceError: unknown): DbError => {
  const state = sqlState(sourceError);
  // No SQLSTATE means the failure never reached a server — a refused socket, a closed pool, a
  // driver that would not load. THAT is unavailability, and it is the only thing that is.
  if (state === undefined) return dbUnavailable(`statement failed: ${statement}`, sourceError);
  // A state the table does not classify still proves the server answered: it read the statement
  // and refused it. `X_DB_STATEMENT_FAILED` says so and carries the server's own words, where
  // `X_DB_UNAVAILABLE` said "set DATABASE_URL" to a developer whose database was fine.
  const code = sqlStateCode(sourceError) ?? 'X_DB_STATEMENT_FAILED';
  const constraint = stringField(sourceError, 'constraint');
  // The relation the constraint belongs to: a constraint name is unique per table, never per
  // database, so a reader matching one by name must know whose it is.
  const table = stringField(sourceError, 'table');
  // `08P01` is the protocol's general complaint, so the pooler's own sentence is what decides, and
  // this one reached no statement: it is the connection every statement of the role would use.
  if (
    state === SQLSTATE.protocolViolation &&
    renderThrowable(sourceError).includes('unsupported startup parameter')
  ) {
    // The identifier characters only: the server's text runs on past the name.
    const parameter = /unsupported startup parameter(?: in options)?: ([A-Za-z0-9_.]+)/.exec(
      stringField(sourceError, 'message') ?? renderThrowable(sourceError),
    )?.[1];
    return new DbError({
      code: 'X_DB_POOLER_OPTIONS_REFUSED',
      cause: `[SQLSTATE ${state}] ${renderThrowable(sourceError)} — statement: ${statement}`,
      fix: poolerOptionsRefusedFix(parameter),
      meta: { sqlState: state },
      sourceError,
    });
  }
  return new DbError({
    code,
    // The server's SQLSTATE and message FIRST, the statement after: a cause is rendered on one
    // line and cut when long, and a column list of any width put the one thing an author needs —
    // `column "host_id" does not exist` — past the cut. The statement is `statementExcerpt`'d by
    // the caller, so the whole line has a known ceiling.
    cause: `[SQLSTATE ${state}] ${renderThrowable(sourceError)} — statement: ${statement}`,
    // A FUNCTION as the replacement, never the string: `String.replace` expands `$&`, `` $` ``,
    // `$'` and `$$` inside a replacement literal, and a constraint name is the server's, not
    // ours — `$` is legal in a Postgres identifier, so `posts_$&_key` would splice the matched
    // `{constraint}` back into the fix line an author is meant to paste.
    fix:
      state === SQLSTATE.idleInTransactionTimeout
        ? IDLE_IN_TRANSACTION_FIX
        : code === 'X_DB_STATEMENT_FAILED' || !Object.hasOwn(SQLSTATE_FIXES, code)
          ? statementFailedFix(state)
          : SQLSTATE_FIXES[code].replace('{constraint}', () => constraint ?? UNNAMED_CONSTRAINT),
    meta: {
      sqlState: state,
      ...(constraint === undefined ? {} : { constraint }),
      ...(table === undefined ? {} : { table }),
    },
    sourceError,
  });
};

/** The embedded development database has no URL to hand psql, so its line names no psql. */
const statementFailedFix = (state: string): string =>
  embeddedDev()
    ? `x errors explain X_DB_STATEMENT_FAILED --json   # SQLSTATE ${state} is the server's verdict on the statement in the cause: fix that SQL, or the rows it names, where it is written`
    : `psql "$DATABASE_URL" -c "<the statement in cause>"   # SQLSTATE ${state} is the server's verdict on it: fix the SQL or the data it names, not the connection`;

/**
 * `close()` gave up waiting for the pool. TERMINAL, and deliberately not retryable: the pool is
 * gone either way — `close()` clears the handle before it awaits — so a caller that retried would
 * be closing a pool that no longer exists. What this reports is that connections were still held
 * when the process stopped waiting, which is a fact about the shutdown an operator has to see.
 *
 * The alternative was to resolve quietly on the deadline, and that is the version that hides the
 * bug: a drain that silently gave up looks exactly like a clean one, and the rows still in flight
 * are lost with no line anywhere saying so.
 */
export const drainTimeout = (ms: number, role: string): DbError =>
  new DbError({
    code: 'X_DB_DRAIN_TIMEOUT',
    cause: `the ${role} pool still held connections after ${String(ms)}ms, so close() stopped waiting`,
    fix: `psql "$DATABASE_URL" -c "select pid, state, query from pg_stat_activity where state <> 'idle'"   # finds the statement that will not finish — or raise drainTimeoutMs in postgresClient({ profile }) for the ${role} role`,
    meta: { drainTimeoutMs: ms, role },
  });

/**
 * The pool answered nothing inside `acquireTimeoutMs`. Distinct from the server's own `53300` and
 * deliberately the same code: to a caller both mean "there was no connection for this unit of
 * work", and a second code would split one runbook in two. Queueing forever instead turns
 * exhaustion into a hang — `/readyz` joins the queue, the kubelet kills the pod, and the next pod
 * inherits the same saturated database.
 */
export const poolAcquireTimeout = (waitedMs: number, max: number): DbError =>
  new DbError({
    code: 'X_DB_POOL_EXHAUSTED',
    cause: `no connection came free within ${waitedMs}ms; every one of the pool's ${max} is in use`,
    fix: SQLSTATE_FIXES.X_DB_POOL_EXHAUSTED,
    meta: { waitedMs, max },
  });

/**
 * `DATABASE_POOL_MAX` is the one pool knob an operator can reach without a rebuild, so a typo in it
 * must refuse at boot rather than silently fall back to the role default — a fleet that ignored the
 * value it was given is the failure the variable exists to prevent.
 */
export const poolMaxInvalid = (received: string): DbError =>
  new DbError({
    code: 'X_ENV_MISSING',
    // `describeValue`, never the value, in the cause AND meta: an operator who pasted a connection
    // string here would read its password in the boot log and every `--json` payload.
    cause: `DATABASE_POOL_MAX is ${describeValue(received)}, which is not a positive integer`,
    fix: 'DATABASE_POOL_MAX=20   # a whole number of connections per process, or unset it',
    meta: { received: describeValue(received) },
  });

/**
 * `withTransaction(fn, { retry: n })` re-ran `fn` from the top `n` times and lost the race every
 * time. The last driver error is kept as `sourceError` so the SQLSTATE survives, and the cause
 * names the count because "it failed again" and "it failed 4 times in a row" are different
 * problems: the second one is contention the application has to reduce, not a retry to add.
 */
export const serializationExhausted = (attempts: number, sourceError: unknown): DbError =>
  new DbError({
    code: 'X_DB_SERIALIZATION_FAILURE',
    cause:
      `the transaction lost its serialization race on all ${attempts} attempts: ` +
      renderThrowable(sourceError),
    fix: "withTransaction(fn, { retry: 8 })   // raise the retry budget — or cut the contention: narrow what the transaction reads, or drop to isolation: 'repeatable read'",
    meta: { attempts },
    sourceError,
  });

export const sqlUnsafe = (received: string, position: number): DbError =>
  new DbError({
    code: 'X_SQL_UNSAFE',
    cause:
      `interpolation #${position} in a sql\`\` template is ${received}, ` +
      'which cannot be bound as a parameter',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the fix shows the tagged template to paste
    fix: 'sql`… ${scalar} …`   // a scalar binds as $n; a nested sql`` fragment composes; wrap audited SQL in raw()',
    meta: { position, received },
  });

export const identifierUnsafe = (name: string, why?: string): DbError =>
  new DbError({
    code: 'X_SQL_UNSAFE',
    cause: `${JSON.stringify(name)} is not usable as a Postgres identifier${why === undefined ? '' : `: ${why}`}`,
    fix: "identifier('users')   // a plain table/column name — identifiers cannot be bound as parameters",
    meta: { name },
  });

/**
 * More than one command in a text that gets **spliced** — into `DECLARE … CURSOR FOR`, or sent
 * whole on a driver that degrades to the simple protocol. `X_SQL_UNSAFE` rather than a validation
 * code for the same reason `branchNameInvalid` uses it: a second command riding an interpolated
 * statement is an injection, not a typo. Only the first is bounded by the guards `readOnlyQuery`
 * just installed, so `SET LOCAL statement_timeout` was undone by the second while `guards` still
 * reported `timeout:5000ms` — a defeated layer reported as an engaged one.
 */
export const multipleStatements = (statement: string, count: number): DbError =>
  new DbError({
    code: 'X_SQL_UNSAFE',
    cause: `a read-only query must be ONE statement; this text holds ${count}: ${statement}`,
    fix: 'await readOnlyQuery(first); await readOnlyQuery(second)   # one statement per call',
    meta: { count },
  });

/**
 * An index method that is not one of the set. `X_SQL_UNSAFE` for the reason `isolationLevelInvalid`
 * uses it: `create index … using <method>` takes no parameters, so the method is SPLICED into the
 * statement text, and an operand TypeScript never saw is an injection rather than a typo — the
 * identical hole a `columnName` built from an unvalidated `meta.name` carried into `create table`.
 *
 * `describeValue`, never the value, for the reason that one gives: this cause is folded into a
 * problem document and a log line.
 */
export const indexMethodInvalid = (received: unknown): DbError =>
  new DbError({
    code: 'X_SQL_UNSAFE',
    cause: `an index method must be 'btree' or 'gin'; got ${describeValue(received)}`,
    fix: "indexes: [{ on: ['tags'], using: 'gin' }]   # or leave it out for the btree default",
  });

/**
 * An isolation level that is not one of the three. `X_SQL_UNSAFE` for the reason
 * `branchNameInvalid` uses it: `BEGIN` takes no parameters, so the level is SPLICED into the
 * statement text — `withTransaction(fn, { isolation: fromConfig })` with an operand TypeScript
 * never saw is an injection, not a typo.
 *
 * `describeValue`, never the value: this cause is folded into a problem document and a log line,
 * and an operand that arrived from a request body has no key left to redact once it is baked into
 * a message. The three legal spellings are in the `fix:`, which is what the caller needs.
 */
export const isolationLevelInvalid = (received: unknown): DbError =>
  new DbError({
    code: 'X_SQL_UNSAFE',
    cause: `an isolation level must be one of 'read committed', 'repeatable read' or 'serializable'; got ${describeValue(received)}`,
    fix: "withTransaction(fn, { isolation: 'serializable' })   # or 'repeatable read', or 'read committed'",
  });
