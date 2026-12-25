# @ultimat3/db — agent notes

Tier 1 — it imports `@ultimat3/core` and nothing else. That placement is load-bearing:
`@ultimat3/entity` (tier 2) owns the Postgres driver and reaches down to this package for it.
**Never** import `entity`, `jobs`, `http` or anything higher — entity snapshots arrive as a parameter
(`EntityDescriptionLike`), never as an import.

| Rule | |
|---|---|
| Deps | none. `@electric-sql/pglite` is an **optional peer**, imported by variable specifier inside `loadPgliteDriver()`. **No ORM** — `entity`'s hand-written `postgresDriver()` is the production backing |
| SQL | `sql` binds `$n`; anything non-scalar and non-fragment throws `X_SQL_UNSAFE` |
| A name reaching a `fix:` | `shellInertIdentifier()` (`sql.ts`), the ONE screen (`identifier()` accepts a backtick and `$`). A refused name is left OUT of the command, never escaped into it. `migration-errors.ts` (which `sql.ts` imports from) screens through core's `renderFixShellArg` instead |
| Escape hatches | `raw()`, `identifier()`, `literal()` — each call is an audit point. `literal()` is the tree's ONE SQL-string-literal escape (`scripts/sql-literal-copies.ts`, pinned at zero); it emits `E'…'` only when the value carries a backslash |
| SQLSTATE | one reader, `sqlState()` (`sqlstate.ts`). Never read `error.code` for a SQLSTATE |
| Reading a caught value | `renderThrowable()` from core (`checkDb` backs `/readyz`) |
| Errors | subclass `DbError`; never `throw new Error` in source. A test simulating a database failure throws `dbUnavailable()`; one simulating the caller's body failing throws a bare `Error` on purpose |
| New code | `bun run new-error-code <CODE> --package db --title '…' --fix '…'` writes `DB_OWNED_ERROR_CODES`, `DB_ERROR_TITLES` and the wiki row; then pin it in `errors.test.ts`. Constructors live where imports allow (`migration-errors.ts`, `invariant-errors.ts`, `drift-errors.ts`, `dump-drift.ts`); `src/index.ts` re-exports all |
| A value ambient across an `await` | `asyncContext<T>(subject)` from core — never `new AsyncLocalStorage`. Three scopes: `transaction.ts`, `attribution.ts`, `expected-loop.ts` |
| Exports | explicit in `src/index.ts`; no `export *` |
| Keyset | `keyset.ts`; SQL `keyset-seek.ts`; null tags `keyset-position.ts` (entity's) |
| Files | < 200 LOC (the `packages/db/src/**/*.ts` path instruction), one responsibility, `kebab-case.ts`, test beside source |

Pinned public seam — `@ultimat3/auth`, `@ultimat3/entity` and `@ultimat3/jobs` are written against
these exact names: `SqlFragment`, `sql`, `raw`, `identifier`, `join`, `DbClient`, `DbTx`, `db`,
`setDbClient`, `withTransaction`, `currentTx`.

Deliberate cycle (safe): `client.ts ⇄ transaction.ts`, and `pglite.ts → transaction.ts`. `db()`
consults `currentTx()`; `withTransaction` uses `baseClient()`, never `db()`. Keep both sides
`function` declarations.

## Connections and transactions

- **`pglite.ts` is a pool of exactly one**; `reserve()` (`pglite-turns.ts`) serialises `BEGIN`s. Full rule: `docs/history/db.md`.
- **The third rule is both drivers'**: `client.ts`'s pinned handle also runs direct only while held.
  `release()` is idempotent on both; `DbConnection` and `Turn` are `Disposable`.
- **A pin is held by `using`, never a hand-rolled `try/finally`** (`withTransaction`,
  `readOnlyQuery`); `BEGIN` lives inside the guarded scope.
- **`sqlstate.ts`**: `errno` first, `code` second, shape AND provenance (`isState`: `severity` =
  server; `syscall`/numeric `errno` = socket; else needs a digit). `DB_SQLSTATE_CODES` is closed; `driverError()` is its one consumer, `sendOn` its one caller.
- **`DbTx.origin` is the client the scope was opened on**, never the pin (entity's pinned-repository
  check reads it); a nested scope reports the root's.
- **`withTransaction(fn, { retry })` re-runs `fn` only on `40001`/`40P01`**, default 0; each attempt
  its own pin, `BEGIN` and undo list (`runRoot`); a nested `retry` is `X_INVARIANT`. A re-run waits
  (`transaction-backoff.ts`: 10 ms → 500 ms, full jitter; `{ sleep, random }` are seams).
- **Four codes are `retryable`** (`DB_ERROR_RETRY`); terminal ones stay unclassified
  (`errors-retry.test.ts`). Core's `retry()` executor is NOT adopted.
- **`BEGIN` re-derives its isolation level from the closed set** (`isolationMode`; else `X_SQL_UNSAFE`).
- **An aborted transaction is reported** (`X_DB_TRANSACTION_ABORTED`): `COMMIT` is then refused unsent; rejecting with no SQLSTATE is `X_DB_COMMIT_UNKNOWN`. Full rule: `docs/history/db.md`.
- **A finished scope refuses** (`transaction-guard.ts`): `X_DB_TRANSACTION_CLOSED` once `outcome` left `open`; a coded `abandonment()` at a statement, nested scope, `BEGIN`, `COMMIT`, unless `completeTransaction()` marked the root. **Never in `runOn`.** README.
- **Sibling nested scopes take turns** (`TxState.children`; savepoints are a stack) under a deadline
  (`sibling-turn.ts`, `siblingWaitMs`, `X_DB_SIBLING_SCOPE_TIMEOUT`). A nested
  `isolation`/`readOnly`/`deferrable`/foreign `client` is `X_INVARIANT`.
- **`close()` is BOUNDED by the driver's own `{ timeout }` in SECONDS** (`X_DB_DRAIN_TIMEOUT`). Full rule: `docs/history/db.md`.
- **`dbClientInstalled()` reads `installed`, a flag only `setDbClient` writes**, never `ambient`, which
  the lazy default also fills: a unit test that sent one statement through `db()` must not flip
  entity's `testDriver()` onto a pool nobody asked for.
- **`client.listen` is ONE session beside the pool** (`listen.ts`), never a reserved pin. Full rule: `docs/history/db.md`.
- **`pool-gauge.ts` derives `db_pool_*` from DEMAND** (`Bun.SQL` publishes no occupancy); `client.ts`
  is the one counter. Full rule: `docs/history/db.md`.
- **`client.ts` connects, holds the client and the ambient `db()`**, and opens no socket at import;
  `pool-profile.ts`, `connection-url.ts`, `bun-sql.ts`, `pool-reserve.ts`, `db-health.ts` (`checkDb`),
  `statement-funnel.ts` (`sendOn`/`runOn`), `copy-in.ts`, `pool-gate.ts`, `pool-sweep.ts`, `pool-retire.ts`,
  `pool-listeners.ts` and `pool-timer.ts` hold the rest.
- **`statement-cancel.ts` cancels a POOLED `select` in flight when the ambient `ctx.signal` aborts** (`57014` on the server; `X_ABORTED`, or the coded reason itself). Never a write, never a pin, never a statement sent after the abort. README.
- **`prepared-reads.ts`: a framed read in one flush**, on connections that prepare, a quarter of a `web` or `sync` pool's `max` (`keepForFramedReads`, called by the row-security boot). Always `BEGIN READ ONLY`, every value bound, never waited for; any doubt is the usual three messages. Only the changed plan (`RevalidateCachedQuery`) is sent again.
- **`pool-gate.ts` is the one count of `max`** (`takeSlot`/`freeSlot`), per pool; a wait past `acquireTimeoutMs` is `X_DB_POOL_EXHAUSTED`. Full rule: `docs/history/db.md`.
- **`pool-sweep.ts`: an unanswered statement retires the pool** (`statementTimeoutMs + UNANSWERED_GRACE_MS`), pooled or pinned; age is ticks that fired, never a clock. Full rule: `docs/history/db.md`.
- **`pool-pins.ts`: a pin is swept against ITS bound** (a `statement_timeout` it set; the role's after `COMMIT`/`ROLLBACK`); after a miss it sends nothing. `reserve()` passes `reserveWithin` what the gate left of one budget. **`pool-listeners.ts` holds `client.listen`** and re-dials every session on a retirement, with backoff.
- **`pooler.ts` owns the pooler**: `postgresClient({ env })` is the one reader; everything after asks `client.pooler`. Never a detection. `pooler.live.test.ts`.
- **`idleInTransactionMs` is sent beside `statement_timeout`**; a pooler refusing it is `X_DB_POOLER_OPTIONS_REFUSED`. Full rule: `docs/history/db.md`.
- **`libpq-options.ts` merges the framework's `options` into the operator's**: the framework wins
  on the names it sets, the operator keeps the rest; emitted for all six roles.
- **`DATABASE_URL`'s scheme is screened at boot** (`POSTGRES_SCHEMES`: `postgres:`, `postgresql:`); the
  received scheme is never echoed (it may be a credential).
- **A JS array bound as a parameter is rendered here** (`array-parameter.ts`, `bound-parameters.ts`, called only by `sendOn`) — `Bun.SQL` joins elements with commas. Full rule: `docs/history/db.md`.
- **Every numeric option is screened** through core's `finiteCount` (`replicaClient`'s breaker,
  `migrate`'s `lockWaitMs`, `readonlyQuery`'s `timeoutMs` — only an explicit `0` disables it — the pool
  profile, `reapBranches`' `maxAgeMs`).

## Observation

- **No observer slot** (v31): every statement is a `db.statement` event on core's bus, emitted by
  `traceStatement` (`statement-span.ts`), the ONE shell both funnels (`statement-funnel.ts`,
  `pglite.ts`) call; guarded by `subscribed('db.statement')`, on success and failure, a
  subscriber's throw contained by the bus. A subscriber issues no SQL. A `set*Observer` is
  `X_INSTRUMENT_SLOT_FORBIDDEN`. `callerStack` is read at funnel ENTRY, built only under
  `captureStatementStacks()` (the `statements` fixture).
- **`attribution.ts`**: `withStatementAttribution(entity, op, fn)` — guard first (two strings, no
  allocation; the guard is `subscribed('db.statement')`), a scope not a parameter, innermost pair wins; the funnels stamp it on both settle paths.
  `@ultimat3/entity`'s `postgresRepo` is the one producer.
- **`statement-shape.ts`**: `statementFingerprint(event)` (`entity.op` when attributed, else collapsed
  text) and `statementKind(text)` off `statementVerb(text)`. Read by `x dev`'s ledger and
  `@ultimat3/testing`'s `statements` fixture. It counts nothing.
- **`statement-span.ts`**: `withStatementSpan` wraps the send alone — `db.<verb>`, kind `client`,
  core's `SEMCONV` attributes only. **Opened for every statement**, subscriber or not.
- **`slow-statement-log.ts`** — `db.statement` subscriber; the runtime installs it.
- **`expected-loop.ts` is the ONLY suppression**: `expectedQueryLoop(reason, fn)`, innermost reason,
  blank is `X_INVARIANT`; the funnel stamps `expected`; it suppresses a verdict, never a statement.
  The framework's own loops declare themselves (`migrate()`, `rollback()`, admin's `search.ts`).
  Sibling: `expectedSeqScan` (plan sweep's exemption).
- **`failure-store-pg.ts` writes `x_failures` through `outsideTransaction`** — the 5xx rolled the
  request's transaction back. Table applied by the boot (`FRAMEWORK_SCHEMA`) whether capture is on
  or not; bundles only (counts are `x_error_groups`'). `failurePurgeTarget` has no default window.
- `@ultimat3/jobs` never imports this package; its statements reach the bus via `dbExecutor`
  (`db-executor.ts`, the ONE `PgExecutor` builder), unattributed.

## Migrations

- **The migration lock is polled** (`pg_try_advisory_lock` every `MIGRATION_LOCK_POLL_MS` until
  `MIGRATION_LOCK_WAIT_MS`, then `X_MIGRATE_CONCURRENT`), declared with `expectedQueryLoop`;
  `recordingClient` stubs the lock as `locked: true`.
- **`lock_timeout` is the migration's** (`SET LOCAL` inside each migration's transaction, from the
  `migrate` profile's 3 s). `migration-step.ts` applies a script.
- **`-- transaction: false` runs a migration outside a transaction** (`concurrent-index.ts`); a
  concurrent statement in a transactional one is `X_MIGRATION_CONCURRENT_IN_TRANSACTION`. Full rule: `docs/history/db.md`.
- **`migrate-lock-retry.ts` sends again on `X_DB_LOCK_TIMEOUT`**.
- **`rolling.ts` decides WHAT a previous release trips over** (a closed list); `rolling-errors.ts` holds every `X_MIGRATION_ROLLING_UNSAFE`. Full rule: `docs/history/db.md`.
- **The advisory lock is held by one pinned session, and `migrate()`/`rollback()` run every statement
  on it.** `lock: false` reserves nothing and takes no lock; no shipped path passes it
  (`migrate-pin.test.ts`). `migrate.live.test.ts` pins concurrent and failed-midway runs.
- **One send is one statement**: `applyScript` sends `statementsOf(script)` one at a time. Full rule: `docs/history/db.md`.
- **`destructive.ts` decides WHAT is destructive**: `up` only, four forms (`drop table`, `drop
  column`, `truncate`, `alter column … type`) on blanked text; a marker is a top-level line comment
  (`marker-line.ts`). `X_MIGRATION_DESTRUCTIVE` (ship) ≠ `X_MIGRATION_IRREVERSIBLE` (generate).
- **`migration-lock-lint.ts`** — `X_MIGRATION_LOCK_HEAVY`: `set not null` with no prior validate,
  non-concurrent `create index` on an existing table; `-- lock-heavy: true` admits; ids > `LOCK_HEAVY_SINCE`.
- **The ledger audit asks one question**: `auditLedger`'s `foreign` is `!known.has(row.id)`.
- **Embedded dev's fix is `embeddedResetFix()`** at every `X_MIGRATION_CONFLICT` / `_ROLLBACK_DESTRUCTIVE` site when `embeddedDev()`. `rollback({ confirm })`: under the lock, before any `down`. Why: `docs/history/db.md` (2026-11-19).
- **`refuseDependentViews(tx, script)`** (`dependent-view.ts`) runs before each migration's first statement. Full rule: `docs/history/db.md`.

## Generation (`x db gen`)

- **`generate.ts` reads an index, never re-derives one** — `IndexDescriptionLike` carries columns,
  unique, `where`, `order`, `using`, and (`index-key-ddl.ts`) `expression`, `orders`, `include`,
  `operatorClass`; each absent hashes as before. No column is `X_INVARIANT`.
- **An index's ACCESS METHOD is carried end to end**.
- **`index-plan.ts` walks both directions**; a removal and a `concurrently: true` build on a live table go to the non-transactional step (`concurrent-plan.ts`). Full rule: `docs/history/db.md`.
- **An entity's INVARIANTS reach the DDL** (`invariant-ddl.ts`): `check` a named constraint, `unique` a unique index, `assert` nothing. Full rule: `docs/history/db.md`.
- **A COLUMN's CHECK is a named constraint too** (`check-ddl.ts`): one list (`declaredChecks` =
  `columnChecks` then `invariantChecks`), named `<table>_<column>_check` (Postgres' own name); an add on
  an existing column is `drop constraint if exists` then `add constraint`; two declarations naming one
  constraint are refused. `checkPlan` takes the `rebuilt` set.
- **A default's VALUE crosses the seam** (`ColumnDefaultLike`, `defaultExpression`); a description
  carrying only `hasDefault` is reported on `GeneratedMigration.unrendered` and a `-- UNRENDERED`
  comment block — never a refusal, never on an empty diff.
- **`literal()` DOES receive caller input** (`column-default.ts`); `E'…'` only with a backslash, so
  every migration on disk stays byte-identical (`generate-default.live.test.ts`, `sql.test.ts`).
  `readonly-role.ts` and `branch.ts` are safe only by their ordering after `identifier()`.
- **A retype spans its default** (`retypeOverDefault`): `42804` otherwise.
- **A retype moves its dependents aside** (`retype-dependents.ts`, `retype-keys.ts`): the ordinary diff puts them back, never twice. Full rule: `docs/history/db.md`.
- **A generated column** (`generated-column.ts`): plain → generated rebuilds (`rebuilt`), consented
  as a drop (`column-drop.ts`); rest: `docs/history/db.md` (2026-10-31). `generate-generated-{column,rebuild}.live.test.ts`.
- **`REPLICA IDENTITY FULL` is a PARAMETER** (`GenerateOptions.replicaIdentityFull`, from the CLI's
  `db-generate.ts`; `replica-identity.ts`): recorded `true` or absent, as a union; last in `up`; an
  undeclared name skipped; `down` reverts it unless this migration created the table.
- **`appendOnly: true` is a trigger** (`generate-append-only.ts`, `ultimate_append_only`); drift is
  `X_APPEND_ONLY_TRIGGER_MISSING` (`drift-append-only.ts`).
- **A foreign key is `alter table … add constraint`** after every table statement (`foreign-key-plan.ts`); a table drop's bucket runs first, children-first (`drop-order.ts`). Full rule: `docs/history/db.md`.
- **`same-tenant.ts`**: `sameTenant` is `foreignKeysOf`'s composite; `withSameTenantIndexes` opens `generateMigration` and `snapshotOf`, idempotent; `set null (a)` is one spelling. `foreign-key-plan.test.ts`. Why: `docs/history/db.md` (2026-11-02).
- **The deferred step holds keys too** (`concurrent-plan.ts`, phases in `stepStatements`; `down` reversed).
- **Lifecycle triggers are one list per table** (`generate-triggers.ts`: `declaredTriggers`,
  `triggerPlan`, `recordTriggers`): `history` → `ultimate_history` + `ultimate_history_guard`
  (`generate-history.ts`), each `countedIn` → `ultimate_count_<crc32>` on the CHILD
  (`generate-counter.ts`). Triggers, not the repository: only a trigger sees `updateAll`, a cascade
  and raw SQL. A history image stores `HistoryDescriptionLike.text` (`int8`/`numeric`) as digits and
  `.instants` (`timestamptz`) as UTC ISO ms, as memory does (`generate-history-values.live.test.ts`).
  Recorded on the snapshot; a NEW counter is recounted in the same migration. Drift:
  `drift-triggers.ts` (`X_LIFECYCLE_TRIGGER_MISSING`; `retain` on a partitioned table is
  `X_ENTITY_RETAIN_INVALID`).
- **Views**: `generate-view.ts`.
- **The tenant policy** (`row-security.ts`) reads each setting in a subquery, once per statement. An older text is renewed by the next `x db gen` (`renewPolicies`), never in the transaction. Changing it: `RELEASED` and `row-security-escape-fixture.ts`.
- **`partitionBy`** (`generate-partition.ts`): one plpgsql `ultimate_partitions` named/bounded for migration and `partitionMaintenance` alike; `X_MIGRATION_PARTITION_CHANGE`. README.
- **`retired.ts`: a retired column**.
- **`entity-shape.ts` holds the `*Like` interfaces** (every later field optional).
- **`snapshot-json.ts` writes a fixed point of Biome** (an array collapses when it fits at `<= 100`
  with its trailing comma); `snapshot-json.test.ts` runs `biome format`.
- **`declaredSchema()` answers the NEWEST migration's snapshot or `undefined`** (`checkDrift`:
  `unknown-schema`; `x db gen`: `X_MIGRATION_SNAPSHOT_MISSING`). Both fixes: restore the sidecar
  (`git checkout --`), else delete the migration's files FIRST, then `x db gen`; both screened.

## Drift and introspection

- **`checkDrift()` is the post-migrate verification** (live catalog vs the ledger just written, asked
  by `@ultimat3/cli`'s `runMigrations`), returned never thrown. The OTHER `X_DB_DRIFT` is the CLI's
  `checkSourceDrift`. Neither grows the other's half.
- `compareTable` compares existence, **nullability** (the DECLARED key's columns excluded) and the
  **primary key** in column order (`changed-primary-key`, fix = one `psql -c` of the pair; `primary-key.ts`
  holds `x db gen`'s arm, its `drop not null`s, its two refusals). The type is not compared.
- **A missing CHECK is drift, compared by NAME**: `TableDescription.checks` (declared: name and
  expression) vs `TableDescription.checkNames` (catalog: `conname` for `contype = 'c'`, always written
  by `introspectSchema()`, `[]` included). Only the declared side is judged; never a `changed-check`.
  `drift-check.live.test.ts`.
- `compareTable` judges declared indexes (`missing-index`, `changed-index` over method, key parts
  — `drift-index-keys.ts`: expression presence, per-key directions, INCLUDE, operator class —
  column list, uniqueness, predicate presence, direction; `asc` is `null`); never expression or
  predicate text. `introspect-index.ts` reads them, each part only when present.
- `compareForeignKeys` matches on where a key points (`foreignKeyTarget`, the one copy) and compares
  `onDelete` through `onDeleteRule` (`changed-foreign-key`; its fix, `changed-column`'s and
  `missing-check`'s are one `psql -c` too — `repair()`, schema-scoped off `public`).
- `introspectSchema()` reads index keys in `indkey` order and a key's two column lists together
  (`unnest(a, b) with ordinality`); `introspect-embedded.test.ts`.
- **`table-storage.ts`**: a framework table's `fillfactor`/`unlogged`/`autovacuum`
  (`table-autovacuum.ts`), one value; `tableDdl`: create + alters; `table-storage-drift.ts`: `pg_class`.
- **`appTables()`** excludes all of `x_` for drift; `introspectSchema()` only `x_migrations`.
  `nonAppRelations` (`app-relation.ts`): extension-owned, views, matviews, foreign tables,
  partitions — always excluded.
- **A partitioned parent is a table, a partition is not**; a concurrent build on one is
  `X_MIGRATION_CONCURRENT_PARTITIONED`. `docs/history/db.md` (2026-11-06).
- **`dbDrift()` lives in `drift-errors.ts`** (it needs `shellInertIdentifier`), the only one.
  `errors.ts` registers `DB_ERROR_TITLES` unconditionally.
- **`not-valid-constraint`** (`compareValidated`): `notValidNames` is catalog-only (`convalidated`),
  declared side judged, keys by target; fix = the validate statement.
- `drift-findings.ts` holds the `DriftDifference` constructors and `DriftKind`; `drift-missing.ts` the
  missing/rebuilt ones (table, column, index, foreign key); `drift.ts` keeps the comparisons. **No
  drift fix is `x db migrate`**: the ledger holds the migration, so it applies nothing — every fix is a
  `repair()` from the snapshot or `byHand()`, run and re-checked by `drift-repair.test.ts`.

## The schema dump

- **Its own entry: `@ultimat3/db/schema-dump`** (`schema-dump-entry.ts`). The barrel is in every
  role's boot graph and must evaluate none of this family — `schema-dump-entry.test.ts`.
- **Two readings of one catalog, never mixed.** `introspectSchema()` → `SchemaDescription`, the entity vocabulary a snapshot is diffed in.
- **Sorted in JS** (`byCodeUnit`), never `order by` and never `localeCompare`: collations differ.
- **`renderSchemaDump()` is pure**; `schema-dump-table.ts` spells one table. `quoted()` escapes any
  catalog name — `identifier()` refuses whitespace and `"`, which a migration may have created.
- **`x_` owner → `framework/` twin** (`FRAMEWORK_TABLE_PREFIX`). No list is handed in.
- **What cannot be rendered is named** (`unrenderedRows` → `unrendered.sql`); never render a
  partition as a plain table (`partition-order.ts`). Full rule: `docs/history/db.md`.
- **`loadSchemaDump()`**: one transaction, `check_function_bodies` off, a savepoint per file, and
  only `42P01`/`42883`/`42704` are retried. Its refusal is `X_SCHEMA_DUMP_DRIFT` (`dump-drift.ts`).
- **`object-drift.ts`**: `unexpectedObjects(live, expected)` compares IDENTITY (kind, table, name,
  arguments). The live side is the operator's Postgres, the expected side a PGlite replay.
- **No app path here.** Where the dump lives, which engine replays, and when it is written are
  `@ultimat3/cli`'s (`db-schema-dump.ts`). `schema-load.contract.test.ts` reads the reference app's
  migrations as text and runs on Postgres when `TEST_DATABASE_URL` is set.
- **`pglite-extensions.ts` is the one linker** (`linkPgliteExtensions`); a name read from migration
  text is screened by `pgliteExtensionExport` before it reaches a specifier. Full rule: `docs/history/db.md`.
- **`pglite-snapshot.ts`**: `snapshotDir` makes a `memory://` boot a restore, keyed by PGlite version.

## Branches, replicas, read-only

- **`reapBranches` sweeps branches of THIS database**: marker `ultimate:branch:<base>:<iso>`, split
  on the ISO tail; an unparseable one is skipped, never dropped. The CLI's `ls`/`drop` scope by name prefix.
- **Read replicas are opt-in twice**: `DATABASE_REPLICA_URL` (`default-client.ts`), and `withReplicaReads(fn)` (`replica-scope.ts`). `withTransaction` stays on the primary; `isPlainRead` is an allow-list; the breaker is core's.
- **An answer KEPT past the request reads in `withPrimaryReads(fn)`** (`readsPrimary()` asks). **A cancelled read is no verdict** (`replicaUninvolved`): never re-run or counted.
- **Read-your-writes is one comparison** (`replica-position.ts`): `pg_current_wal_insert_lsn()`
  after the write, never `pg_current_wal_lsn()` (it trails under `synchronous_commit = off`), vs the
  standby's `pg_last_wal_replay_lsn()`, sampled once per `POSITION_CACHE_MS`. Unknown = primary.
- **This package owns no "is this SQL a write?" lexer.** Layers: `ensureReadOnlyRole()`, `readOnlyQuery()` (one statement; it throws), then `@ultimat3/mcp`. Full rule: `docs/history/db.md`.
- **`db-diagnostics.ts` is `dbDiagnostics()`, on its own entry `@ultimat3/db/diagnostics`**: facts,
  never a verdict (`checkDb` stays `/readyz`'s); a section fails alone; no statement reads a user
  table.

```bash
bun test                      # from packages/db
bun run typecheck
```

Gotchas:

- `exactOptionalPropertyTypes` — declare optional fields as `x?: T | undefined`.
- `noUncheckedIndexedAccess` — array reads are `T | undefined`; `chunks[i] ?? ''` everywhere.
- `recordingClient()` is test-only, checks SQL text: a verdict on Postgres' answer runs on `pgliteClient()`.
- A test proving a pin came back uses `reservableOver()` (`fake-reservable-fixture.ts`).
- `ALTER DEFAULT PRIVILEGES` is scoped to an object's creator, so layer 1 covers future tables only for
  the roles in `creators` (default: the connected user).
- `Bun.SQL` is reached lazily inside `connect()` — importing `client.ts` must not open a socket.

Why, and each rule in full: [`docs/history/db.md`](../../docs/history/db.md).
