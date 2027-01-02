# @ultimat3/db 🐘

Postgres access for Ultimate: parameterised SQL, transactions, migrations, drift detection,
branch databases, and a read-only client for anything an LLM drives.

`bun add @ultimat3/db` · guide: [Entities And Migrations](https://github.com/developerz-ai/ultimate/wiki/Entities-And-Migrations)

Tier 1. Imports `@ultimat3/core` only. No runtime dependencies; `@electric-sql/pglite` is an
**optional peer**, loaded at first query and only by the embedded driver. **No ORM backs any of
this** — `@ultimat3/entity`'s hand-written `postgresDriver()` compiles every statement out of the
`sql` / `identifier` / `join` fragments below; this package declares the narrow structural types it
consumes (`DbClient`, `SqlFragment`, `EntityDescriptionLike`) so the SQL stays readable and the
boundary stays thin.

## Public API

```ts
import { db, sql, raw, withTransaction, currentTx, setDbClient } from '@ultimat3/db';

declare const cache: { restore(id: string): void };

declare const orgId: string;
declare const id: string;
type Post = { readonly id: string; readonly orgId: string; readonly title: string };

const rows = await db().query<Post>(sql`select * from posts where org_id = ${orgId}`);

await withTransaction(async (tx) => {
  await tx.execute(sql`update posts set likes = likes + 1 where id = ${id}`);
  tx.onRollback(() => cache.restore(id));      // fires in reverse order on rollback
}, { isolation: 'serializable', readOnly: false });
```

| Export | |
|---|---|
| `sql` / `raw` / `identifier` / `literal` / `join` | fragment builders |
| `keyset({ scope, keys, after, limit })` | keyset paging for a raw join: `{ select, where, orderBy, limit, page(rows) }`, [below](#paging-a-raw-join-keyset) |
| `shellInertIdentifier()` | `As of 2026-08-26`: a quoted identifier that is also inert wherever a human PASTES it — or `null`. The one screen a catalog name goes through before it reaches a `fix:`. `identifier()` answers about SQL and **accepts** a backtick and a `$`, which are exactly what a shell substitutes inside double quotes, so a column called `$(id)` inside `x db gen "add $(id)"` runs `id` on paste |
| `client.copyIn(target, rows)` / `canCopyIn(client)` | `As of 2026-11-11`: `COPY … FROM STDIN` on `postgresClient()`, its pins, a `DbTx` on one and the replica router (to the primary) → [Bulk load: `copyIn`](#bulk-load-copyin) |
| `db()` / `baseClient()` / `setDbClient()` | the ambient client; `db()` returns the open tx if any |
| `dbClientInstalled()` | `As of 30.0`: whether `setDbClient` installed a client that is still in place. Never builds the lazy default. `@ultimat3/entity`'s `testDriver()` asks it on every repository call |
| `ambientClient()` | `As of 31.30`: the client `db()` would use now — installed, or the lazy default once built — else `undefined`. Never builds. A caller that displaces it with `setDbClient` reads it to restore or close it |
| `dbExecutor(client = db)` | the client as `@ultimat3/core`'s `PgExecutor` (`query(text, values)`) — what a jobs, idempotency, notify or MCP confirmation store takes. The client is resolved per statement: the default reaches the boot's client even when declared at module scope, and joins an open `withTransaction`; `() => pool` pins one pool whatever transaction is open |
| `DbTx.origin` | `As of 2026-08`: the client the transaction was **opened on** — `options.client` or `baseClient()`, never the reservation it runs statements through. `@ultimat3/entity` compares a pinned repository's client against it, so a pinned repo joins its own shard's transaction instead of being refused |
| `withTransaction()` / `currentTx()` | transaction scope; `currentTx()` is the outbox seam. `{ retry: n }` (`As of 2026-08`) re-runs `fn` from the top on a `40001`/`40P01` and on nothing else — default 0, so `fn` must be idempotent before you ask for it. Each re-run **waits first**, `As of 2026-08-23`: exponential from 10ms, capped at 500ms, full jitter (`@ultimat3/core`'s `backoffDelay`). A budget of 0 waits not at all. **A transaction the server aborted is reported as one**, `As of 2026-10-02` → [Transactions that end badly](#transactions-that-end-badly) |
| `completeTransaction()` / `refuseAbandoned()` | `As of 2026-11-02`: the mark that takes the open root's statements and COMMIT past an abandoned scope (a keyed action's), and the check for a write that goes through no `DbTx` (`@ultimat3/entity`'s `writing()`, the enqueue facade) → [Transactions that end badly](#transactions-that-end-badly) |
| `ambientScopeGuard()` | `As of 2027-01`: a check of the scope it was taken in, asked when called: it throws the `X_DB_TRANSACTION_CLOSED` that a statement on that scope's handle would. For a write that opens a `withTransaction` of its own only to be whole, and is a part of the scope it was called in. Take it before, call it inside: the scope may end while it waits for a sibling |
| `liveTxConnection()` | the connection of the transaction still **open** on this async context, or `undefined`. `currentTx()` keeps answering a finished scope's handle to a promise chain the body forgot to await; this is the one that says whether a statement sent now is really inside a transaction. `@ultimat3/action` reads it before binding an idempotency settlement to a commit |
| `transactionRevision()` | `As of 2026-12`: a number for this stretch of the transaction still open here, `undefined` outside one. It moves with every statement that is not provably a plain read, a lock, a `ROLLBACK TO` and a `select` calling an app's function (`select raise_price(30)`) included, and is never seen twice: keep a value read inside a transaction under it, and neither a later write nor a rollback can be answered by it. `@ultimat3/query` keys its request memo by it. A view or an operator over a function that writes is not in the text, and is not seen |
| `transactionLive()` | `As of 2026-12`: the open transaction's own mark, `undefined` outside one. `value` turns `false` when the root ends, however it ends: a COMMIT whose answer was lost runs neither `onCommit` nor `onRollback`, and this still tells |
| `sqlState()` / `isRetryableState()` / `SQLSTATE` | `As of 2026-08`: the SQLSTATE a driver error carries, and the closed table from it to a code. `Bun.SQL` puts it on `errno`; PGlite puts it on `code`; **one** reader answers for both |
| `migrate()` / `rollback()` / `readLedger()` | the `x_migrations` ledger. `rollback({ steps })` reverses the most recently **applied** migrations (`applied_at`, then id, both descending), `As of 2026-11-19` — not the highest ids: a branch merged late applies an older id after a newer one, and is the first undone. `rollback({ confirm })` is called once, under the migrate lock and before the first `down`, with the exact `LedgerRow`s about to be reversed: throw (or return a promise that rejects — it is awaited) to refuse, and nothing is reversed. `x db rollback [--steps n]` is the command over it. On the embedded development database (`development`, no `DATABASE_URL`) `X_MIGRATION_CONFLICT` and `X_MIGRATION_ROLLBACK_DESTRUCTIVE` lead their fix with `x stop --json && x db reset` (rows lost; `x db seed` refills) in place of `psql "$DATABASE_URL"` and `x deploy --image`, which have nothing to dial there; restoring the file (`git status`, `git log` for an edit) stays in the line |
| `withMigrationLock(client, waitMs, fn)` | `As of 2026-12-30`: `fn` on one pinned session that holds the migrator's advisory lock and that no `statement_timeout` bounds, `X_MIGRATE_CONCURRENT` once `waitMs` is past. For DDL no transaction may hold, which the framework's own schema step builds large indexes with. Not through a transaction pooler |
| `ledgerAheadOfBuild()` / `ROLLBACK_ALLOW_DESTRUCTIVE_ENV` | `As of 31.30`: the ledger split when it is exactly a rollback onto a newer build's schema (every unknown row newer than the newest shipped, nothing pending), else `undefined` and `auditLedger` refuses it; a destructive row ahead throws `X_MIGRATION_ROLLBACK_DESTRUCTIVE` unless named in the variable. `migrate()`'s own first step, exported so `x db status` judges a ledger as `x db migrate` will |
| `statementsOf()` | `As of 2026-08`: a SQL script → the statements a driver sends one at a time. One send is one statement, so `migrate()` splits with this — a `;` inside a literal, an identifier, a dollar-quoted body or a comment is data |
| `withReplicaReads()` | `As of 2026-08-24`: the scope inside which a plain read may be served by a replica — until it writes, after which every read in it is the primary's. No scope open, nothing routes |
| `withPrimaryReads()` | `As of 2026-12`: every read in `fn` is the primary's, without the surrounding scope counting as written. For an answer kept past the request, a cache entry or a stored page: filled from a standby milliseconds behind, it would keep the row a write just replaced |
| `readsPrimary()` | `As of 2026-12`: whether a read here goes to the primary for certain. What a reader holds from one that did not may be a moment old, and is no part of an answer that is kept |
| `poolerFromEnv()` / `POOLER_ENV` / `PoolerMode` / `POOLER_WAIT_MS` / `statementBound()` / `lostStatementBound()` / `StatementBound` / `poolerSessionRequired()` | `As of 2026-11-03`: a connection pooler in the path (`pooler.ts`), and the two bounds as the session reads them. [Pool sizing by role](#pool-sizing-by-role) |
| `replicatedClient()` / `ReplicaStats` / `REPLICA_URL_ENV` | `As of 2026-08-24`: one `DbClient` over a primary and a standby. `baseClient()` builds one when `DATABASE_REPLICA_URL` is set and the single-pool client when it is not |
| `INDEX_METHODS` / `IndexMethod` / `indexMethodOf()` / `indexMethodSql()` / `declaredMethod()` | `As of 2026-08-24`: an index's access method — `btree` or `gin`, closed. Absent is `btree`, the live side is read open (whatever `pg_am` said), and the DDL literal is re-derived from the set rather than spliced from the input |
| `IndexDescriptionLike.expression` / `.orders` / `.include` / `.operatorClass` · `INDEX_OPERATOR_CLASSES` / `requiredExtension()` | `As of 2026-11-12`: the index parts past a plain column list — one expression key (`unique (lower(email))`), a direction per key, INCLUDE payload columns (btree), `gin_trgm_ops` (gin; `requiredExtension()` answers `pg_trgm`). Each optional, absent hashes and renders as before; drift compares each, an expression by presence only |
| `tableStorage(table, { fillfactor?, unlogged?, autovacuum? })` / `tableDdl()` / `storageAlters()` / `tableStorageDrift()` / `readTableStorageDrift()` | `As of 2026-11-14`: a **framework-owned** table's storage parameters as one value; `autovacuum` (`TableAutovacuum`: `vacuumThreshold`, `vacuumScaleFactor`, `analyzeThreshold`, `analyzeScaleFactor`) states when autovacuum visits it. `tableDdl(storage, columns)` renders `create [unlogged] table if not exists … with (fillfactor = n, autovacuum_… = v)` plus the idempotent `alter`s that bring an existing table to it at framework-schema apply; drift reads `relpersistence`/`reloptions`, each difference with its `alter` as `fix`. A bad name, fillfactor or autovacuum value is `X_SQL_UNSAFE` at import |
| `slowStatementLog({ thresholdMs })` | one `warn` `db.statement.slow` line per slow statement shape per 10 s, with request/trace ids and no bind values; returns the unsubscribe |
| `lockHeavyStatements()` / `migrationLockHeavy()` / `LOCK_HEAVY_MARKER` / `LOCK_HEAVY_SINCE` | `X_MIGRATION_LOCK_HEAVY`: `set not null` with no prior validate, non-concurrent `create index` on an existing table; `-- lock-heavy: true` to admit; judges ids > `LOCK_HEAVY_SINCE` |
| `isPlainRead()` | `As of 2026-08-24`: whether a statement may leave the primary. An allow-list — everything it cannot vouch for is the primary's |
| `checkDrift()` / `diffSchema()` / `assertNoSchemaDrift()` | drift, with a `--json` report. `checkDrift()` is the **post-migrate verification** — the live database against the ledger: columns, declared indexes (access method `As of 2026-08-24`, columns, uniqueness, direction, and whether a predicate is there at all — never its text), declared CHECK constraints by NAME (`missing-check`, `As of 2026-08-25` — never a predicate, which the catalog answers rewritten) and declared foreign keys, matched on where the key points and not on its constraint name, with the `on delete` rule compared through one normalisation `As of 2026-08-19` |
| `declaredSchema()` / `expectedSchema()` | `As of 2026-08`: the schema the migrations write down, or `undefined` when the newest one carries no snapshot — never an older snapshot standing in for it |
| `parseSnapshot()` | `As of 2026-08`: a `<id>.snapshot.json` sidecar validated to the last nested field, or `undefined`. `{"tables":[null]}` is valid JSON and is not a schema |
| `snapshotJson()` | `As of 2026-08`: the sidecar's **bytes** — the JSON Biome would have printed, trailing newline included. The one writer of a `<id>.snapshot.json`, because `JSON.stringify(…, null, 2)` is not formatter-clean and an app's `lint` step rejected the file `x db gen` had just written |
| `snapshotChange(before, now, parent)` · `sidecarHash(json)` | `As of 2026-12-25`: what a migration changed of the state it was generated after, which is what its sidecar holds: `needs` (`SNAPSHOT_NEEDS`, the release that reads it), `after`, `base` (the parent's hash, of its JSON), the changed tables whole, the dropped ones by name, every view when one moved |
| `snapshotStates(sidecars)` · `brokenSnapshot(migrations)` | the chain read back: the whole schema each migration left, by its parent and not by its place, so a branch's state never holds the other branch's. A sidecar with `tables` is a whole schema, as before. A parent that is gone or was edited since, or a form of a newer release, is `Migration.snapshotTrouble`, and `brokenSnapshot` its error |
| `isLedgerMissing()` | `As of 2026-08`: whether an error is Postgres' `undefined_table` for `x_migrations` — the one condition a caller may read as "nothing applied" |
| `appTables()` | `As of 2026-08`: the live schema minus the `x_` namespace — no migration declares the ledger, the queue, the outbox or an auth table, so none of them is drift |
| `sameTenantKeyName()` | the name of a same-tenant composite key, `<table>_<column>_tenant_fkey`, within 63 bytes. `ColumnDescriptionLike.sameTenant` is what makes a key composite; `@ultimat3/entity`'s memory driver reads this so its refusal names the constraint Postgres would |
| `generateMigration()` | `x db gen "<name>"` — reversible up/down SQL, and `destructive` for the marker the file must carry. `As of 2026-08` a foreign key is its own `alter table … add constraint`, emitted after every table statement: inline, a `references()` had to point at a table entity registration order happened to create first, and `down` had to drop them in an order it did not control. `As of 2026-08-19` a **removed** `references()` emits its `drop constraint` (it emitted nothing, and the snapshot then denied a constraint the database still held), a changed `onDelete` is a drop-and-add rebuild, and a declared `on delete` rule reaches the clause at all. `As of 2026-08-25` a **retype** drops the partial indexes and CHECK constraints written against that column first and restores them in `down`: Postgres compiles both predicates against the old type and cannot recompile either, so `alter column … type text using …::text` was `42883 operator does not exist: text = post_status` and the migration aborted mid-run. A plain btree over the column is left alone — measured, Postgres rebuilds that one itself. `As of 2026-08-26` `replicaIdentityFull` names the tables a live query subscribes to and emits one `alter table … replica identity full` each, last in `up`, recorded on the snapshot so the next generation emits none — a parameter and never an entity field, because the live-query set is a tier-3 fact (`replica-identity.ts`) |
| `declaredIndexes()` / `invariantChecks()` / `constraintNameFor()` | `As of 2026-08-25`: the DDL an entity **invariant** becomes — a `check` as a named `CONSTRAINT`, a `unique` as a partial-capable unique INDEX, an `assert` as nothing. `EntityDescriptionLike` had no `invariants` field for three majors, so a regenerated migration silently held **none** of them, including the composite UNIQUE `upsertAll`'s `on conflict` is inferred against |
| `declaredChecks()` / `checkPlan()` / `columnChecks()` | `As of 2026-08-25`: **every** CHECK a table declares — a column's own (`enumerated()`'s value set, `tz()`'s IANA whitelist, `locale()`'s tags, money's currency pattern and scale bound) and an invariant's — on ONE list, so `createTable`, `diffTable` and `snapshotOf` agree about what exists. A column's check reached `create table` **inline and anonymous** and nothing else: the snapshot recorded none and the diff had no arm, so a value added to `enumerated()` generated no migration and a regenerated ENUM column came back as bare `text`. The name is `<table>_<column>_check` because that is the name **Postgres itself mints** for the old anonymous form — measured — so the repair lands on the constraint an already-generated database is holding; `checkPlan` emits `drop constraint if exists` before the `add` for exactly that column, because a bare add is `42710` there and a no-op everywhere else |
| `defaultExpression()` / `ColumnDefaultLike` | `As of 2026-08-25`: a column's `default` as SQL. A DECLARED default (`{ kind: 'value', value }`) wins; `gen_random_uuid()` and `now()` stay as the inference for a description that carries only `hasDefault` |
| `unrenderedOf()` / `unrenderedComment()` / `UnrenderedDeclaration` | `As of 2026-08-25`: what the generator could **not** write, on `GeneratedMigration.unrendered` and as a `-- UNRENDERED` block at the top of a non-empty `up`. A generator that emits less than the declaration in silence is the defect the whole file exists against, and `x verify`'s `drift` step reads a source hash — it never reads the SQL, so the loss was green. **`unrenderedOf(entities, current)` takes the recorded schema**, required and nullable: a rule declared as an `assert` reaches no SQL by design and is no loss on its own, but one whose CHECK a previous migration RECORDED is dropped by this run and reported by nothing — five in `examples/dummy`, and `@ultimat3/cli`'s `repairFix` then offered `x db gen "drop <name>"` as the repair for the loss that command performs |
| `isNonTransactional()` / `NO_TRANSACTION_MARKER` / `isConcurrentIndexStatement()` / `concurrentIndexTarget()` | `As of 2026-10-31`: the `-- transaction: false` marker a migration carries to run outside a transaction, and the concurrent index statements that need it → [Indexes built concurrently](#indexes-built-concurrently-and-every-index-drop) |
| `rollingUnsafeStatements()` / `hasRollingUnsafeMarker()` / `ROLLING_UNSAFE_MARKER` / `retiredColumnsIn()` / `retireAndContractPending()` / `migrationRollingUnsafe()` | `As of 2026-11-02`: the rolling-deploy rail — would the previous release trip over this `up`? A closed list (`drop column` with no earlier `-- retires`, `rename column`, `rename table`), read by the `drift` step past `rollingSince`, and the pair `migrate()` refuses pending together in production |
| `recordRetired()` | `As of 2026-11-02`: `snapshotOf` one step on, keeping a retired column and what hangs off it on the record. `x db gen` and the `drift` step both read through it, so they cannot disagree about one |
| a renamed column (`rename-answer.ts`, `column-rename.ts`) | `As of 2026-12`: `generateMigration({ name: 'rename title to headline', rollingUnsafe: true })` writes `rename column` and renames what was named after it; `down` reverses it with every value. A column that left while one of the same type arrived throws until the name says `rename a to b` or `drop a`, whatever the flags; so does a `rename` of a name no leaving column has, while one leaves unanswered, and so does a name with one whole answer and a clause that is none (`rename title to headline, rename body to`): it names the clause. `posts.title` names one table's column where two tables lose one of that name: `rename posts.title to headline, drop notes.title` |
| a table leaving the schema (`drop-order.ts`) | throws `X_MIGRATION_IRREVERSIBLE` until `allowDestructive`. `As of 2026-12`, when a table new in the same step has every column of it, retired ones apart, the `fix:` opens with `table: '<old name>'` on that entity: the table and its rows stay, and there is nothing to migrate. With the flag it is dropped, and nothing is asked, unless the migration's own name asks to rename it (`rename posts to articles`, to whatever): that is refused under the flag too, and the line it prints puts `drop posts` in place of that clause alone |
| a column leaving a table (`column-drop.ts`) | `As of 2026-11-19`: a plain column declared `generated` is `drop column` + `add column`, so it is asked what an ordinary drop is asked — `X_MIGRATION_ROLLING_UNSAFE` unless the column was retired first or `rollingUnsafe` is set, then `X_MIGRATION_IRREVERSIBLE` unless `allowDestructive` — and the result carries `rollingUnsafe: true` for a column never retired. The `down` of any column drop re-creates the indexes and foreign keys the previous snapshot recorded over the column (a key whose target table the same migration drops is a `--` note); the rows are not restored. An index counts as over the column when it depends on it any way Postgres drops it for — a key, an `include` column, a partial predicate or an expression that reads it — so its restore is in the drop's own `down`, never a follow-up step's. A `.snapshot.json` whose `dataType` holds a second statement is not a snapshot (`parseSnapshot` answers `undefined`) |
| `destructiveStatements()` / `hasDestructiveMarker()` / `isDestructiveMigration()` / `DESTRUCTIVE_MARKER` | `As of 2026-08`: the destructive-SQL rail — does this `up` drop, truncate or retype, and does the file declare it with `-- destructive: true`? One classifier, read by `x db gen` when it writes the marker and by `x verify` when it demands one |
| `stripSqlNoise()` | comments, literals, dollar-quoted bodies and quoted identifiers blanked **in source order**, so a reader sees the operation and not the prose. Shared by `readOnlyQuery()` and the destructive rail |
| `introspectSchema()` | live schema → `SchemaDescription`. **App tables only**, `As of 2026-08-24`: a relation an extension owns (`pg_depend`, `deptype = 'e'`) and anything that is not an ordinary or partitioned table are excluded before the fold, and an explicit `exclude` cannot bring them back. **A partition is not app schema either** (`relispartition`, `As of 2026-11-06`): its parent is judged — keys, indexes, checks, triggers — and carries `partitioned: true`; a key Postgres clones per partition (`conparentid <> 0`) is not read |
| `introspectCatalog()` / `CatalogDescription` / `emptyCatalog()` | **`@ultimat3/db/schema-dump`.** `As of 2026-10`: the WHOLE schema in the catalog's own spelling — extensions, enum and domain types, sequences, tables, indexes, foreign keys, views, functions, triggers — sorted in code-unit order, plus `unrendered`: what exists and the dump cannot spell. Comparable only to another reading of itself; `introspectSchema()` stays the entity-vocabulary reading a snapshot is diffed in |
| `renderSchemaDump()` / `SchemaDumpFile` | **`@ultimat3/db/schema-dump`.** `As of 2026-10`: a catalog → the schema dump's files. Pure and byte-deterministic. [The schema dump](#the-schema-dump) |
| `loadSchemaDump()` | **`@ultimat3/db/schema-dump`.** `As of 2026-10`: build a schema from those files, in one transaction, retrying a file that names something not created yet |
| `compareSchemaDump()` / `reloadDifferences()` / `schemaDumpDrift()` / `schemaDumpDifferenceOf()` | **`@ultimat3/db/schema-dump`.** `As of 2026-10`: `X_SCHEMA_DUMP_DRIFT` — committed files against rendered ones in both directions, and load-equals-replay as a comparison |
| `unexpectedObjects()` | **`@ultimat3/db/schema-dump`.** `As of 2026-10`: the triggers, functions, views, types and sequences a live catalog holds and an expected one does not, as `unexpected-object` drift. Identity, never definition text. Its `fix:` is one `psql -c` command that prints the object's definition, qualified by the catalog's schema — `\d+` a view, `\dT+` an enum, `\dD+` a domain, `\d` a sequence or a trigger's table, `pg_get_functiondef` by namespace for a function — with the repair as its comment |
| `PgliteOptions.extensions` / `linkPgliteExtensions()` | `As of 2026-10`: Postgres extensions to link at boot, by name — a list, or a function for a caller whose list is read from disk. `linkPgliteExtensions(names)` answers `{ linked, missing }` without booting anything: `missing` is what the installed PGlite ships no bundle for, which is how `@ultimat3/cli` decides a replay needs a real Postgres. A missing name is skipped at boot and refused by `create extension` itself |
| `PgliteOptions.snapshotDir` | `As of 2026-10`: a directory for the post-`initdb` snapshot, so an in-memory boot is a restore (~0.4 s against ~2.7 s). Keyed on the PGlite version alone — `initdb` never sees a linked extension, so one snapshot serves every set; checksummed, never trusted, written by temp-name-then-rename. Ignored for a data directory on disk |
| `createBranch()` / `dropBranch()` / `reapBranches()` | copy-on-write branch databases. `As of 2026-08-19` the marker comment records the **base** as well as the instant (`ultimate:branch:<base>:<iso>`, on `BranchInfo.base`), and `reapBranches()` sweeps only branches of the database it is connected to — one Postgres hosting two Ultimate apps used to mean one app's nightly reap dropped the other's branches. A pre-3.x marker records no base and is skipped, never dropped |
| `pgliteClient()` / `branchPglite()` | the embedded database — Postgres in this process |
| `ensureReadOnlyRole()` / `READONLY_ROLE` | a `NOLOGIN`, SELECT-only Postgres role — layer 1 of `db.query`'s defence |
| `readOnlyQuery()` | one statement inside `BEGIN READ ONLY` with a statement timeout — layer 2 |
| `dbDiagnostics()` / `DIAGNOSTICS_LIMIT` / `DIAGNOSTICS_TIMEOUT_MS` (from `@ultimat3/db/diagnostics`) | `As of 2026-11`: what the database is doing now, as seven sections (`blockers`, `activity`, `slowQueries`, `unusedIndexes`, `invalidIndexes`, `notValidConstraints`, `deadTuples`), each `{ available: true, rows }` or `{ available: false, code, reason, fix }` → [Diagnostics](#diagnostics). `x db diagnostics` prints it |
| `urlForDatabase(url, name)` / `urlForUser(url, user, password)` (from `@ultimat3/db/url-target`) | `As of 2026-12`: the same server, another database or role. Drops `?dbname=` and `?database=`, or `?user=` and `?password=`, in any case: `Bun.SQL` takes them over the URL's own part. A URL without a host gets the one the driver takes for it, `PGHOST` included, once a role is set. Where the driver would take anything else from the result, the answer is `X_DB_UNAVAILABLE`, never the URL as it was |
| `DbStatementEvent` / `StatementAttribution` (types, core's) | `As of 2026-11` (v31): every settled statement, both drivers, is one `db.<verb>` client span — **always, production included** — carrying `db.system.name=postgresql`, `db.query.text` (parameterised) and `db.operation.name`; and one `db.statement` event on core's bus while anything subscribes: `subscribe('db.statement', (e) => …)`. No subscriber is one map read |
| `expectedSeqScan()` / `expectedSeqScanReason()` | `As of 2026-11`: the one way a hand-written statement says it reads its table whole — `x exercise`'s plan sweep lists it exempt with the reason instead of `X_QUERY_UNINDEXED`. Same shape as `expectedQueryLoop()`: required, non-blank, innermost wins. A small table says it once on the entity: `scan: '<why>'` |
| `expectedQueryLoop()` / `expectedQueryLoopReason()` | `As of 2026-08`: the one way to declare a loop of queries deliberate — the reason rides on every statement it issues as `DbStatementEvent.expected` |
| `withStatementAttribution()` / `statementAttribution()` | `As of 2026-08`: the `{ entity, op }` pair on `DbStatementEvent.attribution`, scoped exactly like `expectedQueryLoop()` — `@ultimat3/entity`'s `postgresRepo` is the one producer |
| `statementFingerprint()` / `statementKind()` / `statementVerb()` | `As of 2026-08`: what shape a statement is — `entity.op` when attributed else its own collapsed text, read or write from the leading verb. One rule, so two detectors group identically |
| `recordingClient()` | **test-only** in-memory `DbClient`: records SQL text, executes none — pins what is sent; a case whose verdict is the database's answer runs on `pgliteClient()` |

### `@ultimat3/db/adapter`

`As of v31`: what a host or driver wires, never what an app calls. The `.` barrel is the app API;
the types below stay on it too wherever a `.` signature names them.

| Export | |
|---|---|
| `defaultClient()` | the boot's client, built from `DATABASE_URL` (and `DATABASE_REPLICA_URL`) |
| `loadPgliteDriver()` | the optional `@electric-sql/pglite` peer, imported by variable specifier |
| `PostgresClientOptions` / `ReplicatedClientOptions` | the pool options `postgresClient()` / `replicatedClient()` take |
| `ReservableClient` / `ListeningClient` | a client that pins one session; one that holds a `LISTEN` |

`PostgresFailureStore`, the `x_failures` store's shape, is on `.` only: no `runtime.ts` field takes
one, so it is no port.

## `sql` is parameters-only

String interpolation is how every SQL injection ships, and an agent writing SQL cannot be
trusted to remember the difference between a value and a fragment. So:

- scalars (`string`, `number`, `boolean`, `bigint`, `Date`, `Uint8Array`, arrays, `null`) become
  `$1..$n` and never touch `.text`. A value that cannot be SENT — an Invalid Date, a ragged array —
  is `X_INVARIANT` before the driver is called, never `X_DB_UNAVAILABLE`; a `Uint8Array` inside an
  array is one `bytea` element. Both drivers refuse alike;
- a nested fragment is spliced and its parameters are renumbered;
- **anything else throws `X_SQL_UNSAFE`** — including an object shaped like a `SqlFragment` that
  `sql`/`raw` did not produce;
- `raw(trusted)` is the one audited escape hatch, `identifier(name)` the safe way to interpolate
  a table or column, `literal(text)` for utility statements that reject bound parameters.
  `As of 2026-11-09` `identifier()` also refuses a NUL and a name over 63 **bytes**
  (`sql.ts`'s `MAX_IDENTIFIER_BYTES`), which Postgres would truncate without an error (`X_SQL_UNSAFE`).

## Failure bundles: `x_failures`

`postgresFailureStore()` is the store `failureCapture` (`app.config.ts`) installs: every statement
runs `outsideTransaction`, because the request that failed rolled its own transaction back.
`find(id)` takes a bundle, request or trace id; `latest(fingerprint)` the newest of a group;
`list({ code })` the summaries `x repro --list` prints. Retention has no default window:
`failurePurgeTarget(store, { keepMs })` is a `purge()` target. The table is applied by the boot.

## Paging a raw join: `keyset()`

`As of 2026-11-06`. The handle pages with `.after()`; a join it cannot say pages with this. Four
fragments to splice and `page(rows)`, which answers core's `Page`.

| Rule | |
|---|---|
| A key | `{ column: SqlFragment, kind: 'timestamptz' \| 'uuid' \| 'text' \| 'integer' \| 'bigint', direction }`, last key the tiebreak |
| Precision | selected as `col::text` under `_keyset_<n>`, bound back as `$n::<kind>`: a microsecond survives, a `Date` would floor it and drop rows |
| The seek | uniform direction: one row comparison, Index Only Scan on a matching index. Mixed: the or-chain |
| `order by` | the bare columns. `date_trunc('milliseconds', …)` there is a Parallel Seq Scan and a sort (100 ms against 0.2 ms, 300,000 rows); the scaffolded `repo-raw-sql` guard reports it |
| A nullable key | `As of 2026-11-14`: `nullable: true`, NULL placed by `nulls: 'first' \| 'last'` (default `asc nulls last`, `desc nulls first`, as the entity driver). Written into `order by`, carried in the cursor as present/absent, seeked by the or-chain. Never the last key |
| A null key | on an undeclared key, `X_KEYSET_NULL_KEY` on any row of a page, whatever its size; a nullable last key is the same code at `keyset()` |
| The cursor | core's signed codec; scoped to `scope` plus every key's column, kind and direction (and a nullable key's NULL placement). Another read's is `X_CURSOR_INVALID` |
| `limit` | a whole number ≥ 1 (`finiteCount`), read as `limit + 1` |
| `direction`, `kind` | `As of 2026-11-09`: `'asc'`/`'desc'` and the five kinds, exactly — anything else is `X_INVARIANT` at `keyset()`. The `order by` splice is re-derived from the closed set, never the caller's text. Map a request's sort onto the two literals yourself |

Proven on both engines: `keyset.live.test.ts` (Postgres) and `keyset-embedded.test.ts` (PGlite)
walk four rows inside one millisecond across page boundaries, and assert the plan holds no sort;
the same suites walk a nullable key under all four direction × placement orders, every row once.

## Transactions that end badly

`As of 2026-10-02`. Postgres aborts the WHOLE transaction on any statement error and answers the
`COMMIT` that follows with the tag `ROLLBACK` and no error. `withTransaction` used to resolve on
that, fire `onCommit`, and store nothing.

| Situation | What happens |
|---|---|
| the body catches a failed statement and returns | `X_DB_TRANSACTION_ABORTED`, cause = the first failing statement; `ROLLBACK`, `onRollback` undos run, `onCommit` never fires |
| the fallible statement sits in a nested `withTransaction` and THAT is caught | only the savepoint rolls back; the outer scope commits. This is the fix the error names |
| a nested body swallows a failed statement | the nested call rejects with `X_DB_TRANSACTION_ABORTED`; its savepoint is rolled back and the outer scope is usable again |
| `ROLLBACK TO SAVEPOINT` itself fails | the nested call still rejects with the body's error; the root is marked aborted and its `COMMIT` is refused, never sent |
| two nested scopes under `Promise.all` | run one after the other, per parent scope — savepoints are a stack, and interleaved ones destroyed each other |
| a task outlives the nested scope it began in, the outermost one still open, and opens another | `As of 2027-01`: it is a scope of the innermost one that has nothing ended around it: its turn among that one's, its `onCommit` at the outermost COMMIT. A single statement it sends lands there too where the nested scope was released; where that one, or one around it, rolled back, it is `X_DB_TRANSACTION_CLOSED`, and so is a write of `@ultimat3/entity` that takes a transaction of its own to be whole |
| a nested scope still runs when one around it rolls back, as the loser of a `Promise.all` inside a nested scope does | `As of 2027-01`: what it wrote is undone with that one and its `onCommit` is dropped. An `onRollback` it registers from then on runs at once, one from before when its body ends. Its next statement, and its own end, are `X_DB_TRANSACTION_CLOSED`. The outermost scope commits as if it had not been there |
| a nested scope still runs when one around it is released | `As of 2027-01`: its rows are part of the scope outside that one and its `onCommit` runs at the outermost COMMIT. If it fails after that, no savepoint is left to undo its rows alone, so the scope they are part of is refused, `X_DB_TRANSACTION_ABORTED` |
| a nested scope still runs when the outermost one commits | that COMMIT keeps the rows it has, so its `onCommit` effects run and its `onRollback` undos do not; its next statement is `X_DB_TRANSACTION_CLOSED` |
| a nested scope waits past `siblingWaitMs` (default `SIBLING_SCOPE_WAIT_MS`, 30 s; `0` = no deadline) for its sibling | `X_DB_SIBLING_SCOPE_TIMEOUT`, naming the parent and the savepoint holding the turn. The shape it exists for: a body awaiting a sibling started after it, which waits for itself — a permanent hang before the deadline. The waiter never opened and its place is handed on |
| any `COMMIT` answered `ROLLBACK`, on either driver | `X_DB_TRANSACTION_ABORTED` from the statement funnel (`commit-tag.ts`) — covers an abort the scope never saw and a hand-written `COMMIT` |
| `COMMIT` rejects with a SQLSTATE (a deferred constraint, `40001`) | rolled back: the server's error surfaces, undos run |
| `COMMIT` rejects with NO SQLSTATE | `X_DB_COMMIT_UNKNOWN`: neither `onCommit` nor `onRollback` runs, and it is never retried |
| a nested scope opened for another tenant than the root's | it runs, and with row security on it does not do what it says: Postgres is told the tenant once, by the outermost `BEGIN`, so in there an insert for the other tenant is refused (`42501`), and a read or an update does not find its rows, which reads as done. `crossTenant()` inside a tenant's transaction is the same: it sees that tenant's rows alone. Said once for each place in your code (`As of 2027-01`), `db.transaction.tenant_changed` with the code `X_DB_TENANT_CHANGED`: at `error` with row security on, at `warn` without, where nothing is wrong yet. 34.0.0 refuses it in both. A scope that names no tenant runs in the one around it. Postgres is not told the new tenant instead: a statement of the outer scope that runs beside it on the same connection would be judged by it, and read another tenant's rows |
| a nested scope passes `isolation`, `readOnly: true`, `deferrable: true`, or a `client` other than the root's | `X_INVARIANT` — a savepoint can honour none of them; `retry` was already refused |
| a statement on a handle once the outermost scope ended, or once its own scope or one around it rolled back: an un-awaited promise, a `Promise.all` loser | `X_DB_TRANSACTION_CLOSED`. `As of 2026-11-02` for the outermost scope, where it fell through to the pool and autocommitted; `As of 2027-01` for a nested one, where it was committed with the outermost one. An `onCommit` registered on a handle that rolled back is dropped, an `onRollback` runs at once. `await` it, or `outsideTransaction(fn)` |
| `ctx.signal` aborted with a coded reason (`X_TIMEOUT`, a job's cancellation), at a statement, a nested scope, a `BEGIN` or a `COMMIT` | `As of 2026-11-02`: that reason is rethrown, the same object, and the scope rolls back. An uncoded abort (a client hang-up) changes nothing. `ROLLBACK` and `ROLLBACK TO` are never refused. A statement on the pool, outside any transaction, is not refused here: `@ultimat3/entity`'s writes ask at their own funnel |
| the same abort after `completeTransaction()` marked the root | statements and `COMMIT` go through: `withIdempotency` marks a reservation it created, because the settle rides that COMMIT |

Only a failure carrying a SQLSTATE marks the scope aborted: a refusal raised before the send left
the transaction untouched.

## Read-only access for anything an LLM drives

`As of 2026-07`: a bug in one defence must not become a write, so `db.query` on the MCP dev
server stacks independent layers rather than trusting a single gate. This package owns the two
layers that are Postgres facts rather than MCP facts — the tool-boundary layers (pre-parse scan,
policy) live above it, and `@ultimat3/mcp` imports nothing of this package but one lexer rule,
`endOfBlockComment` (a nested `/* */` ends where Postgres ends it, `null` when it never closes).

```ts
import { db, ensureReadOnlyRole, readOnlyQuery } from '@ultimat3/db';

declare const statement: string;

const role = await ensureReadOnlyRole(db());                   // layer 1, once at boot
const { rows, guards } = await readOnlyQuery(statement, { role }); // layer 2, per statement
```

| Layer | Export | |
|---|---|---|
| 1 | `ensureReadOnlyRole()` | idempotent DDL (`grantReadOnlySql()`) for `READONLY_ROLE`, a `NOLOGIN` role granted `SELECT` on every table and nothing else. Returns `null` instead of throwing when the connection cannot create or grant roles — a managed Postgres where the app user isn't a role admin |
| 2 | `readOnlyQuery()` | runs one statement inside `BEGIN READ ONLY`, assumes `role` via `SET LOCAL ROLE` when given one, bounds it with `SET LOCAL statement_timeout` (`READONLY_TIMEOUT_MS` default, `timeoutMs: 0` to disable), and always exits via `ROLLBACK` |

`readOnlyQuery()` reports which guards actually engaged (`result.guards`, e.g. `['txn:read-only',
'timeout:5000ms', 'role:ultimate_readonly']`) instead of assuming every layer held — a silently
degraded layer is a caller's problem to surface, never this package's to hide.

Only layer 1 degrades. `readOnlyQuery()` **throws** — a pool that cannot reserve a connection
(`X_DB_UNAVAILABLE`), a refused `SET LOCAL ROLE`, a failed transaction command, or the
statement's own error. Every caller handles that failure; nothing here swallows it.

`ALTER DEFAULT PRIVILEGES` is scoped to whoever creates an object, so pass
`creators: ['migrator']` when migrations run as a different DB user than the one that ran
`ensureReadOnlyRole()` — otherwise a table created later is not selectable by the role, and
layer 1 covers only what existed at grant time.

## Diagnostics

`As of 2026-11`. `dbDiagnostics({ client?, limit?, deadlineMs? })` answers facts, never a verdict: how bloated is
too bloated differs per app. `checkDb()` stays the readiness probe `/readyz` reads.

| Rule | |
|---|---|
| Read-only, bounded | every section is one catalog statement through `readOnlyQuery()`: `BEGIN READ ONLY`, `DIAGNOSTICS_TIMEOUT_MS` (2 s), a cursor capped at `limit` (default 20). Sequential, so one connection |
| `deadlineMs` | `As of 2026-11-09`: the whole command's budget, the `select 1` probe included. Default: the probe waits 3 s, the command 15 s. On a cold embedded database the probe IS the boot, so `x db diagnostics` passes 30 s there |
| One failure stays one | a section that throws is `{ available: false, code, reason, fix }`; the other six answer. The single throw is a probe (`select 1`) that cannot connect |
| No row values | no statement reads a user table. Session SQL (`activity`, `blockers`, `slowQueries`) has every literal replaced by `?` before it leaves (`db-diagnostics-redact.ts`, over the package's one lexer); a `scheme://user:pass@` in a reason is masked |
| `slowQueries` | reads `pg_stat_statements`; absent (always on PGlite) is `available: false` with the operator's `create extension` + `shared_preload_libraries` fix. The framework never creates an extension |
| `unusedIndexes` | `idx_scan = 0`, unique and primary excluded; each row carries `statsAgeSeconds` (since `pg_stat_reset`, `null` = never) and `replica` — counters are per server |
| `activity` | `queryVisible: false` (and `query: null`) for a session another role owns when this one lacks `pg_read_all_stats` |
| Who sees what | whoever runs it sees the SQL text (redacted) of **every session on the app's database role**, and of every role when that role holds `pg_read_all_stats` or is a superuser: other users' requests, background jobs, `psql` sessions. Literals are `?`, statement shape and identifiers are not. Run it with the credentials of someone allowed to see that |

## Server health gauges

`As of 2026-11`. `startPostgresStatsGauges(executor, intervalMs?)` samples the Postgres server every
`POSTGRES_STATS_INTERVAL_MS` (15 s) — at once, one round at a time, unref'd — and returns an async stop
that awaits the round in flight (release it before the pool closes);
`postgresStatsSampler(executor).sample()` is one round. Run by ONE role (the scheduler): these are server
facts, and every pod reading them would multiply the load for the same numbers.

| Series | What it is |
|---|---|
| `db_server_connections` / `db_server_max_connections` | client backends on the whole server, against its `max_connections` |
| `db_longest_transaction_seconds` | this database's oldest open transaction this role can see (`pg_read_all_stats` widens it), 0 when none |
| `db_autovacuum_backlog_ratio` | the worst table's dead tuples over its autovacuum trigger (global settings): above 1 it is due |
| `db_replication_slot_retained_bytes{slot}` | the WAL each of this database's logical slots holds on the primary; a dropped slot reads 0 |
| `db_stats_sample_ok` | 1 when the last round landed, 0 when it failed and every value above is stale |

Two constant catalog statements per round, no user table, no lock. A failed round never rejects
and logs `db.stats.sample-failed` once per streak; a value the driver did not send as a finite
number leaves the gauge at its last good value. The gauges are declared on the first sample, so a
process that samples nothing exposes none. The chart's alert rules read all six; a
zero autovacuum trigger (threshold 0 over an empty table) is skipped, never a division by zero.

## Index access methods

`btree` is the default and is never written out; `gin` is what makes `@>` / `<@` / `&&` / `?` on a
`json()` or `arrayOf()` column an index lookup rather than a sequential scan.

| | |
|---|---|
| declared | `IndexDescriptionLike.using` — `'btree' \| 'gin'`, closed. Anything else is `X_SQL_UNSAFE` before it reaches DDL |
| absent | `btree`, on every side, through `indexMethodOf()` — so a snapshot written before the field existed reads as what it always was |
| emitted | `create index "posts_tags_idx" on "posts" using gin ("tags");` — and `create index "posts_tags_idx" on "posts" ("tags");` when no method was declared, byte for byte what shipped before |
| refused | a unique GIN and an ordered GIN (`X_INVARIANT`) — Postgres has neither, and the alternative is a syntax error inside `ROLE=migrate` |
| recorded | only when declared, so no existing sidecar is rewritten |
| a method that moved | drop and recreate — Postgres cannot alter one in place |
| drift | a declared GIN against a live btree is `changed-index`, and the live method is reported by the name the catalog gave it |

## Indexes built concurrently, and every index drop

`As of 2026-10-31`. A plain `create index` holds SHARE on the table for the whole build — every
insert, update and delete waits — and a plain `drop index` takes ACCESS EXCLUSIVE, so reads wait
too. `create index concurrently` / `drop index concurrently` take SHARE UPDATE EXCLUSIVE, which
queues neither, and Postgres refuses both inside a transaction block (`25001`).

```ts
import { entity, text, uuid } from '@ultimat3/entity';

entity('runs', {
  columns: { id: uuid().primaryKey(), status: text({ max: 20 }), bank: text({ max: 40 }) },
  indexes: [{ on: ['status'], concurrently: true }],
});
```

| | |
|---|---|
| declared | `IndexDescriptionLike.concurrently` — `true` or absent. HOW the index is built, never WHAT it is: not in its name, not in the snapshot, and switching it on or off for an existing index generates nothing |
| emitted | `create index concurrently if not exists "runs_status_idx" on "runs" ("status");`, down `drop index concurrently if exists "runs_status_idx";` |
| removed index | **always** `drop index concurrently if exists`, whether or not it was built concurrently — down rebuilds it concurrently from the recorded definition. A total unique btree (a shape a UNIQUE constraint may back, where `drop index concurrently` is `2BP01`) is first unhooked by `alter table … drop constraint if exists` in the same step, right before its drop — never in an earlier transaction, whose rollback could not restore it |
| unique index that foreign keys use, replaced by one over the same columns | the keys go with it (`key-swap.ts`, `index-under-key.ts`): the replacement is built first (`<name>_next_<hash of its definition>` when the name stays), one `do` block takes the keys off, drops the old index and puts them back `not valid`, then each of them is validated. A key somebody left `not valid` is not read, unless the step failed between the two and runs again: it cannot say by then which keys were valid, so it tries every key to those columns. A key moves only off the old index: one that uses another index, the primary key's over the same columns as a rule, stays where it is. Where the primary key came after the unique index, a key may still use that one, and is then put back on the primary key's. Not on a partitioned table |
| moved definition | a `concurrently: true` index whose columns, predicate, order or method moved is dropped and rebuilt, both concurrently — between the two the table has neither (name the new shape differently to build it beside the old one) |
| where it does not apply | an index on a table the same migration creates (empty, invisible until COMMIT), and one over a column a retype or a rebuild already holds ACCESS EXCLUSIVE for: both stay in the transaction |
| the files | no concurrent work: ONE transactional migration, as before. Concurrent work only: ONE migration marked `-- transaction: false`. Both: TWO — `<id>.sql` (the transaction) and `<id>_concurrently.sql` (outside it), sorting in that order, each with its own snapshot and hash. Expand → contract: inside the step every build precedes every drop and constraint unhook, so a renamed key's replacement exists before the old key goes |
| the runner | `migrate()` / `rollback()` run a `-- transaction: false` migration one statement at a time: a concurrent statement bare, with **no** `lock_timeout` (a concurrent build waits for every older transaction, and that wait is a lock wait); any other statement in a short transaction of its own under the migration's `lock_timeout`. The ledger row is written after the last statement |
| an interrupted build | leaves an INVALID index holding the name. Before each named `create index concurrently`, the runner reads `pg_index.indisvalid` through `to_regclass(<name>)` and drops an invalid one concurrently first; every statement is `if [not] exists`, so a failed step is simply re-run |
| refused | a concurrent statement in a migration WITHOUT the marker: `X_MIGRATION_CONCURRENT_IN_TRANSACTION`, before `BEGIN` |
| destructive | never — an index holds no row. A column or table drop in the same diff is still marked |

To drop an index on a hot table: delete it from the entity's `indexes`, `x db gen "drop <name>"`,
commit what it writes, ship. The drop is its own non-transactional migration.

## Reads with their own settings

| API | |
|---|---|
| `setLocal(tx, settings)` | the framework's ONE bound `set_config` caller (`beginWith` the one spliced one, below): `select set_config($1, $2, true)`, parameter-bound and transaction-local, so a value ends with its transaction and a pooled connection hands nothing on (`read-transaction.test.ts` greps the tree for a second one) |
| `withReadTransaction(fn, { settings, client })` | `withTransaction(fn, { readOnly: true, client })`, then `setLocal`. Inside an open transaction it joins it, applies the settings, runs `fn` and puts the prior values back |
| `withStatementTimeout(ms, fn, { client })` | one read's own `statement_timeout`, transaction-local. Refused above the bound already in force, and non-positive (`X_DB_STATEMENT_BOUND_INVALID`); firing is `X_DB_STATEMENT_TIMEOUT`. A transaction is the primary's, so a bounded read never reaches a replica |
| `setTransactionSettings(provider)` | the settings every ROOT transaction sets right after `BEGIN` — row security's tenant. One provider; unset costs one comparison |

## Row security (`As of 2026-11`, mechanism)

| API | |
|---|---|
| `enableRowSecuritySql(table, column, type)` | `enable` + `force` + one `ultimate_tenant` policy: `using` and `with check` both `case when (select current_setting('x.cross', true)) = 'on' then true else column = (select nullif(current_setting('x.tenant', true), '')::type) end`. Unset matches nothing. Each setting is a subquery (`As of 2026-12`), so Postgres reads it once per statement and not once per row, and a statement or cursor keeps the tenant it had at its first row. A `case` and not an `or` (`As of 2026-11`): the same rows, but the planner's guess for an `or` turned a tenant's keyset page into a bitmap scan and a sort; a `case` keeps the ordered index scan. A table with an older text (the `or`, or the `case` read per row) is no drift, lets another tenant's rows out of a statement that changes the tenant half way, and gets this text from the next `x db gen` |
| `rowSecureClient(client)` · `rowSecureClientWithReach(client, reach)` | a statement sent outside a transaction while the provider has a tenant is wrapped: `BEGIN [READ ONLY]; select set_config(…)`, the statement, `COMMIT`; the second skips it only for a statement the repository generated (inside `withStatementAttribution`; raw `sql` is wrapped always) and when `reachesRowSecurity(text, reach())` proves it a plain `select` of tables `open` lists, calling only pure built-ins (`row-security-calls.ts`), all ASCII, naming nothing in `guarded`. `reach()` answering `undefined`, or the first: every one is wrapped |
| `client.keepForFramedReads()` · `client.readFramed(settings, fragment, inThree)` | the wrapped bare READ in one round trip (`As of 2026-12-25`, `prepared-reads.ts`): `BEGIN READ ONLY`, the settings, the read and `COMMIT` in one flush, every value bound, on connections that prepare. The first takes them out of the pool's `max` ([below](#a-quarter-of-a-serving-pool-reads-in-one-round-trip)); the boot with `database.rowSecurity` calls it. `inThree()` is the usual three messages: no such connection free, a text not yet warm, more than one statement in it, or a plan a migration changed. `db.statement` shows the read alone |
| `rowSecurityReachOf(client)` | the catalog, read as the serving role: `open` (tables with row security off), `guarded` (tables with it on, views, materialized and foreign tables, the app schemas' functions not in C), `typesRunCode` (an app cast or operator written in SQL, or an app domain with a CHECK, exists: every bare statement is framed) |
| `watchRowSecurityReach(client)` | that reading kept current: `LISTEN x_schema_changed`, which `migrate()` and `rollback()` send with each migration's commit (`announceSchemaChange`); on it, or a re-dialled session, the reading is dropped at once (every bare statement framed) and read again. No LISTEN, or `pooler: 'transaction'`: `current()` is always `undefined` |
| `sentAs(wire, shown)` (internal, `statement-shown.ts`) | the BEGIN batch's spliced text goes on the wire only; spans, `db.statement` text, error excerpts and the sweep read its bound twin (`db.statement.values` carries the values, as for any bound statement). Postgres's own `log_statement` logs the wire text, value included |
| `beginWith(connection, begin, settings)` / `beginBatch` | a root transaction's BEGIN with its settings: one message, `BEGIN; select set_config('x.tenant', '<v>', true)`, on a connection marked `simpleBatches` (the `Bun.SQL` pin) when every name is row security's own (`x.tenant`, `x.cross`: any other may carry a token, and stays bound) and every value `[A-Za-z0-9_.:-]{0,128}`, spliced by `literal()`; else the BEGIN, then `setLocal` |
| `statementTables(sql)` | best effort, never a complete dependency list: each name after `from` / `join` / `update` / `into` / `using`, and a comma list straight after one, last part lowercased. A comma item after a join's condition (`from a join b on …, c`) is missed, so `reachesRowSecurity` never trusts it alone |
| `assertRowSecurityBinds(client)` | `X_DB_ROW_SECURITY_BYPASSED` for a superuser, a `bypassrls` role, or the owner of an unforced table — Postgres exempts all three |
| `rowSecurityRolesSql()` | `x_app` (`nosuperuser nobypassrls`) and `x_migrator` (`bypassrls`, owns tables), with default privileges from one to the other, as text |
| who may create in the schema (`SCHEMA_LOCKDOWN_SQL`, `row-security.ts`, `As of 2026-12-25`) | the first statement `x db gen` writes for an app with a guarded table, once, and again when a release changes it: CREATE on each schema of the migrator's path is taken from PUBLIC and `x_app`. What its holder puts there could run with the migrator's rights during a migration. `migrate()` commits it ahead of the migration that holds it and waits, within that migration's lock timeout, for the transactions the serving roles had open, and for one that has written under a login that may act as such a role, a superuser's included (`schema-closed.ts`; past it `X_DB_LOCK_TIMEOUT` names them; once they are over, a prepared transaction of the database is refused by its gid, `X_DB_ROW_SECURITY_BYPASSED`), so what one of them made meanwhile is seen. PUBLIC holds it on a database made by Postgres 14 or older. A role granted it by name keeps it. A migrator that is neither the schema's owner nor a member of it changes nothing and does not fail: a WARNING with the lines for the owner, and `x doctor` warns with the same ones (`X_DB_ROW_SECURITY_BYPASSED`) |
| what a serving role owns there (`servingRoleOwns`, `assertServingRoleOwnsNothing(client)`, `row-security-role.ts`) | nothing, the schema itself included, or that same statement ends the migration with `X_DB_ROW_SECURITY_BYPASSED` before any statement of its own changed something. The right to create, taken and committed ahead of it, may stay taken where the object was made in that moment. The cause names each object, the `fix:` leads with a look at each and holds the lines that re-own or drop them. A serving role is `x_app`, or one that may INSERT, by a grant to it or to a role it may act as, into a table under a policy or an `x_*` table; what a role owns that such a one may act as counts as its own (`servedObjectsSql`). To be in a role only to hand it on, as Postgres 16 has whoever creates one, is not to act as it. What another role made there through PUBLIC is named in a WARNING and stops nothing. While PUBLIC may INSERT into one of those tables every role serves: that ends the migration too, with the `revoke` as its fix. The second is the same question asked as the connected role, which takes who migrates as a second argument where the caller knows it, which `x doctor` reports as a warning |
| `ROW_SECURITY_ROLES_LOCK` | the name of the advisory lock to hold around those statements on a server others prepare too: the roles are the server's, and two sessions altering one is `tuple concurrently updated`. Taken in a database all of them reach, never in the one that gets the grants |
| `serveAsAppRole(client)` | PGlite's superuser session: the roles, DML on every existing table and sequence to `x_app`, then `set role x_app` |
| `generateMigration({ rowSecurity: { enabled, tenants } })` | `x db gen`: the policy per tenant table, typed off the column, recorded `rowSecurity: true` on the snapshot; off drops it. What a recorded table has is read off the migrations' own text (`declaredSchema` answers it as `tenantPolicies`). An older release's text gets one `alter policy`, in the step outside the transaction: one table's lock at a time, nothing to reverse. One on another column than `tenant:` names is dropped and created in the transaction. One no release wrote is left alone and listed in `unrendered` |
| `rowSecurityDifferences(entities, snapshot, option)` / `rowSecurityDrift(d)` | the flag against the migrations, `X_DB_ROW_SECURITY_DRIFT`. `checkDrift` raises the same code from `policyNames` (catalog: an enabled AND forced table's policies) |

This layer catches forgetting, not hostile SQL in the app's own process: a raw `set_config('x.cross', 'on', true)` lifts it.

## Read replicas

Opt in twice, and the second one is why it is safe.

```ts
// 1. the pool — an environment variable, read once by baseClient()
//    DATABASE_REPLICA_URL=postgres://reader@replica.internal:5432/app

// 2. the scope — reads inside it may be served by the replica
import { db, sql, withReplicaReads, withTransaction } from '@ultimat3/db';

declare const id: string;

await withReplicaReads(async () => {
  await db().query(sql`select id from posts limit 20`); // -> replica
  await db().execute(sql`insert into posts (id) values (${id})`);
  await db().query(sql`select id from posts limit 20`); // -> primary, for the rest of the scope
  await withTransaction(async (tx) => {
    await tx.query(sql`select 1`); // -> primary, always
  });
});
```

| Rule | |
|---|---|
| unconfigured | no `DATABASE_REPLICA_URL` → one pool, statement for statement what it always was |
| no scope | no `withReplicaReads` → nothing routes, whatever is configured |
| read-your-writes | one write anywhere in the scope, at any depth, across any `await`, and every later read in it is the primary's |
| a transaction | always the primary — `reserve()` is delegated there, so BEGIN, the body and COMMIT are one connection on one server. A `readOnly: true` transaction leaves the scope clean |
| eligibility | `select` / `table` / `values` / a read-only `with`, minus locking reads, `select … into` and the functions a standby answers instead of refusing (`pg_advisory_lock`, `set_config`, `nextval`). Everything else is the primary's |
| across requests (`As of 2026-11`) | `withReplicaReads(fn, { minPosition })`: a read goes to the standby only once its `pg_last_wal_replay_lsn()` has passed `minPosition` — sampled once per `positionCacheMs` (50 ms) per client, checked BEFORE the breaker's `admit()` so a read sent to the primary for being behind never spends the half-open probe. Unknown or `null` is the primary. A PARKED replica is not asked at all (`As of 2026-11-19`): the read is the primary's with no statement sent to the standby, so an outage adds no replica timeout to a request that carries a position. `parsePosition` / `formatPosition` / `primaryPosition` (`replica-position.ts`); `ReplicatedClient.primaryPosition()` reads the primary's WAL position. The boot carries it as `__Host-x-pos` + `x-ultimate-position` |
| a replica that fails | the statement is re-run on the primary — exactly-once, because only plain reads are sent there and a `25006` refusal never executed. Three failures in a row park it for ten seconds |
| a caller who leaves (`As of 2026-12`) | their `select` is cancelled on the replica and they are thrown `X_ABORTED` (or the deadline's own error): it is not run again on the primary and says nothing about the replica. If the replica was failing at that moment the failure counts, and still nothing is re-run. A `with`, a `table` or a `values` is not cancelled: it runs to its end, and after a hang-up it is run again on the primary if the replica fails. A value this process refuses to bind (an `Invalid Date`) counts for nothing either |
| an answer that is kept (`As of 2026-12`) | `withPrimaryReads(fn)`: a cache entry on a tag is filled from the primary, one read per miss. The request's other reads stay on the replica |
| observability | `client.stats` (`replica`, `primary`, `fallbacks`, `parked`), and a `db.replica_fallback` warning per fallback |

**The URL must name a read-only standby.** The server's own `25006` refusal is the safety net under
a classifier that cannot be complete; pointed at a writable node a misroute becomes a write on the
wrong server, silently.

**The boot opens the scope per request** (`@ultimat3/cli`'s `runtime-replica-position.ts`) when `DATABASE_REPLICA_URL` is set.

## The drift contract

`checkDrift()` compares `introspectSchema()` against the snapshot the newest applied migration carries —
`expectedSchema(migrations, ledger)`. `declaredSchema(migrations)` is the same read with the ledger
left out: the schema the files *declare*, applied or not, which is what `x db gen` diffs the app's
entities against so generation needs no database at all. One implementation, two callers — a
snapshot that meant one thing to the generator and another to drift is exactly the divergence the
ledger exists to prevent.

**One `X_DB_DRIFT`, two detectors, and which is which matters.** `checkDrift()` is the post-migrate
verification: it needs a database, so it runs where one is open — `runMigrations` in
`@ultimat3/cli`, which is `x db migrate`, `x db reset` and `ROLE=migrate` alike. It is the only one
that can see a column added by hand. The other, `checkSourceDrift()` (also `@ultimat3/cli`), hashes
the entity source against what `x db gen` recorded, opens nothing, and is `x verify`'s `drift` step
— the gate runs in CI with no database, so a check that needed one could not run at all.

A migration the ledger has not recorded is **not** drift: `expectedSchema` reads the ledger's own
subset, so a database that simply has not migrated yet is pending, not divergent. Neither is a
table in the `x_` namespace — `x_migrations`, the queue's tables, the outbox and every
`@ultimat3/auth` table are created by `create table if not exists` at boot and appear in no
snapshot, so `appTables()` drops them before the diff. `introspectSchema()` keeps its own narrower
exclusion (the ledger alone), reserving `x_users` for a schema view that wants it.

**A CHECK the catalog no longer holds is drift, `As of 2026-08-25` — by NAME.**
`pg_get_constraintdef` answers Postgres' own rewriting (`status in ('draft', 'published')` reads
back as `CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text])))`), so the catalog side is
read as `conname` alone and lands on `TableDescription.checkNames`, a **separate field** from the
declaration's `checks`. Only the declared side is judged, so a NOT NULL, an `enumerated()` column's
old anonymous form and an extension's own constraint are all silent; a declared one the catalog
does not hold is `missing-check`, whose `fix:` is the `add constraint` statement as one
`psql "$DATABASE_URL" -c '…'` command against that database, because the migration that declares
it is already in the ledger and `x db migrate` would apply nothing. There is
no `changed-check`: presence is a boolean, a predicate is text, and normalising the text is an
expression parser competing with the server's.

**Nor is a relation an extension owns, `As of 2026-08-24`.** `create extension pg_stat_statements`
in `public` is the CNPG, RDS, Supabase and Neon default, and its view read as `unexpected-table`
with `x db gen "add pg_stat_statements"` as the fix — so every deploy failed terminally and the fix
would have written an extension's internal view into the app's migration set. `introspectSchema()` now
excludes every relation Postgres records as extension-owned (`pg_depend`, `deptype = 'e'`), which is
ownership rather than a name: a `pg_*` prefix rule covers that view and misses `postgis`'
`spatial_ref_sys`. Views, materialised views and foreign tables go with them — no snapshot records
one, so counting them could only ever produce a finding an author has no way to clear. A table
someone created by hand carries no such dependency and is still `unexpected-table`.

Rendered output is pinned byte-for-byte:

```
X_DB_DRIFT: schema differs from migrations
  cause: table "posts" has column "publish_at" not present in any migration
  fix:   x db gen "add publish_at"
```

| Difference | cause | fix |
|---|---|---|
| live column, no migration | `table "T" has column "C" not present in any migration` | `x db gen "add C"` — the name goes through `shellInertIdentifier()`, and one it refuses is left OUT of the command rather than escaped into it (`x db gen "add the undeclared column"`, the name in the cause) |
| migrated column, not live | `table "T" is missing column "C" that migrations declare` | `x db migrate` |
| live table, no migration | `table "T" is not present in any migration` | `psql "$DATABASE_URL" -c '\d "T"'` — one harmless command that shows the table — with the two repairs as its comment: a `create table if not exists` in a migration, then `x db migrate`, or `drop table` where nothing owns it. Never `x db gen`, which diffs a table nothing declares against nothing and writes no file (issue #345). The name goes through `shellInertIdentifier()`, and one it refuses leaves `psql "$DATABASE_URL"   # <the steps>` |
| migrated table, not live | `table "T" is declared by migrations but does not exist` | `x db migrate` |
| index rebuilt differently | `index "I" on "T" covers (…)` / `is unique` / `is descending` / `is partial`, `not what migrations declare` | `x db migrate` |
| foreign key, rule moved | `foreign key "K" on "T" (C) to "R" is on delete cascade, not what migrations declare` — `K` is the constraint the database holds | `psql "$DATABASE_URL" -c '<the drop constraint + add constraint pair>'` — one command, against the drifted database — then `x db migrate` |
| column nullability differs (`changed-column`) | `table "T" allows NULL in column "C" that migrations declare not null` / `forbids NULL in column "C" that migrations declare nullable` | `psql "$DATABASE_URL" -c 'alter table "T" alter column "C" set not null;'` (or `drop not null`) — one command, then `x db migrate`. A table read from a schema other than `public` gets `set search_path = "<schema>";` ahead of the statement, in the same `psql -c` word, so it and every table it references resolve there. A name `shellInertIdentifier()` refuses degrades every one of these three to `psql "$DATABASE_URL"   # <the steps>`: still a command that runs, with no name in it |
| append-only trigger gone (`missing-append-only-trigger`, `As of 2026-10-06`) — raised as `X_APPEND_ONLY_TRIGGER_MISSING`, the one kind with its own code | `table "T" is declared appendOnly, and its trigger ultimate_append_only is missing or disabled` — a disabled (`D`) or replica-only (`R`) trigger counts as missing, because an ordinary session fires neither | `psql "$DATABASE_URL" -c '<create or replace function …; drop trigger if exists "ultimate_append_only" on "T"; create trigger "ultimate_append_only" …>'` against the drifted database, then `x db migrate`. Drop-if-exists first: a disabled trigger still exists, and a bare `create trigger` would fail on it (`42710`) |
| primary key differs (`changed-primary-key`, `As of 2026-10-02`) | `table "T" has primary key (id) as constraint "T_pkey", and migrations declare (slug)` — the constraint named is the one the DATABASE holds — compared in column ORDER; `has no primary key` when the database holds none | `psql "$DATABASE_URL" -c '<drop constraint "<the live key>"; add constraint "T_pkey" primary key (…)>'` — one command, against the drifted database — then `x db migrate`. Nullability is skipped for the DECLARED key's columns only |

`checkDrift()` returns every difference; `assertNoSchemaDrift()` throws the first. `x db migrate` renders
them all as findings and exits non-zero; a `ROLE=migrate` container throws the first one
(`assertNoSchemaDrift`, in `runRole`) and exits non-zero too, because the release phase has one channel —
the exit code — and a deploy that rolled on past a schema nobody can reconstruct is the failure
drift exists to catch. There is no `x db drift`, and `x verify`'s `drift` step is the *source*
detector (`checkSourceDrift`), which needs no database and never calls this.

## Views

`EntityDescriptionLike.view` (from `entity({ view: { sql, materialized? } })`) is emitted by
`generate-view.ts`, never by a table arm: `create [materialized] view` after every table, its
indexes with it when materialized, recorded on the snapshot as `views: [{ name, materialized?,
create }]`. A view whose query or index moved, one that names a table with a column retyped, dropped
or renamed or a table dropped, and each view that names one of those is dropped first and created
again last. The others stay. What was granted on a rebuilt one by hand, on the view or on a column of
it, is on the new one, and nothing else is (`view-grants.ts`): the migration reads it off the catalog
before the first drop and gives it right after its create, in `down` too. That is one transaction in
every file, a `-- transaction: false` one included: the runner sends the rebuild whole, and with it the plain
`create index` statements over the view that follow the last grants block directly, as `x db gen`
writes them. The first other statement ends it. A plain index of the view after that one is built in a
transaction of its own; a `create index concurrently` after the block runs in none, as Postgres asks.
A concurrent index statement inside the rebuild is refused before anything is
sent. Rights read in another transaction may
have been taken back since, so they are named in an error and not given. A grant on a column the new
view does not have ends the migration, which names it, and a `grant` from another session waits for
the migration and fails. A view that goes for good takes its grants along: its `down` says so. A
rebuilt view stays its owner's. Until it is given back it shows nobody more than they may read
themselves, sent statement by statement too: a materialized one is made `with no data`, filled with its
owner's rights and indexed after that, any other is made with `security_invoker`. What was set on it (`security_invoker`, `security_barrier`, `check_option`,
a storage option) is set again before the first grant. A comment made by hand is not kept.
The catalog reading never fills `views`, so drift never reports one.

## Append-only tables

`EntityDescriptionLike.appendOnly` (from `entity({ appendOnly: true })`) is a trigger, written by
`x db gen` (`generate-append-only.ts`) and recorded on the snapshot as `appendOnly: true`:

```sql
create or replace function "ultimate_refuse_append_only"() returns trigger language plpgsql as $append_only$ begin raise exception 'X_ENTITY_APPEND_ONLY: % on %.% is refused, the table is append-only', tg_op, tg_table_schema, tg_table_name using errcode = '23001', hint = '…'; end; $append_only$;
create trigger "ultimate_append_only" before update or delete on "ledger" for each row execute function "ultimate_refuse_append_only"();
```

| | |
|---|---|
| Names | fixed: the trigger is `ultimate_append_only` on every table (a trigger name is per table, so no 63-byte truncation), the function one shared `ultimate_refuse_append_only()` |
| Refuses | UPDATE, DELETE, and the update arm of `insert … on conflict do update`. Not `truncate` — no row write, and `destructive.ts` already gates it |
| The error | message leads with `X_ENTITY_APPEND_ONLY`, SQLSTATE `23001` (`restrict_violation`, class 23: an integrity rule refused it, so never retried) |
| On / off | adding `appendOnly` emits the function (once per migration) and the trigger (drop-if-exists first on an existing table), `down` drops the trigger; removing it drops the trigger, `down` restores both. A dropped table takes its trigger with it; the function is never dropped |
| NOT NULL with no backfill | a NEW NOT NULL column needs a default (or `.nullable()`), and an EXISTING column cannot be turned NOT NULL: `x db gen` refuses both (`X_MIGRATION_APPEND_ONLY_BACKFILL`) rather than emit the usual contract step — the backfill it waits for is an UPDATE the trigger refuses, and a default fills no NULL already stored (`generate-append-only-column.test.ts`) |
| Engines | Postgres and PGlite alike (`generate-append-only.live.test.ts`, `generate-append-only-embedded.test.ts`) |
| Drift | `introspectSchema()` writes `triggerNames` (enabled, non-internal) on every table — the catalog half; `appendOnly` is the snapshot half, never read from the catalog |

## Partitioned tables (`entity({ partitionBy })`)

`As of 2026-12-25`. `EntityDescriptionLike.partition` (`PartitionDescriptionLike`: physical `column`, `interval` from `PARTITION_INTERVALS`, `ahead`, `retain?: { after, afterMs }`) is what `generate-partition.ts` reads.

| Part | What |
|---|---|
| `x db gen`, new table | `create table … partition by range ("<column>")`, its indexes, then `create or replace function ultimate_maintain_partitions(…)`, the `do` block that locks it down, and one call: the current partition plus `ahead`, judged at APPLY time (`now()`) — never a retention sweep |
| `x db gen`, later | the function and its `do` block again, once, when the migrations hold another text than today's (`partition-written.ts`): an older release's, a partitioned entity added or dropped, a changed `ahead` or `retain`. `down` puts the earlier text back, or drops the function where no migration before wrote one. A migration that drops the function has it written again. `ultimate_partitions`, what a release up to 33.3 wrote, is another function, with its caller's rights: neither half touches it, the pods of that release go on calling it, and a comment in the migration holds the line that drops it later. Until the new one is there `maintainPartitions` calls that one, which works for the tables' owner. A migration that replaces the function stops first where the schema it works in has none and another one of the database has (`PARTITION_HERE_SQL`). A `do` block of the framework's is known by the label it opens with (`blockLabel`, `sql-tokens.ts`): one of your own that calls the function, or holds the label further down, is yours. No shipped migration is edited |
| `partitionMaintenance(description, now, { from? })` | the function call, every value bound: creates ahead (and back to `from`'s partition, sweeping nothing then). To the table's owner it NAMES expired partitions with their schema and their state (`attached`/`pending`/`detached`); for any other role it retires the oldest one and answers it in `dropped`, one per call: a second call makes nothing, and drops the next one that has expired. `null` on a plain table. It names this release's function, so after an upgrade it works once the migration has run; `maintainPartitions` does before |
| `maintainPartitions(client, description, now, { from?, lockTimeoutMs? })` | what `@ultimat3/jobs`' `partitions()` runs: creation, committed on its own, in a transaction with `set local lock_timeout` (`PARTITION_LOCK_TIMEOUT_MS`, 5 s; a wait past it is `X_DB_LOCK_TIMEOUT`, retryable), then retirement. As the owner, per expired partition: `comment` (`RETIRING_COMMENT`), `detach … concurrently` outside any transaction, `drop`, each judged again under its own lock: a table that has taken the name since is neither marked nor dropped. A renamed table keeps its partitions under the old name: they hold their periods, and expire, like any other. A partition has expired when the end of its range has, as the catalog holds it, whatever its name says; one without an end never does. The mark holds that end, since a detached table has no range, and the oid of the table it was a partition of: a table that has that one's name since drops nothing of it. A detached table with the mark of a release up to 33.3, which holds none, is left for a person. So is one with a row from that end on, attached over another range since it was marked: the run fails with `X_MIGRATION_PARTITION_CHANGE` and the line that keeps it. So it does where the detach, which goes by the name, reached another table than the marked one: that is kept, detached. An expired partition another role owns is retired by a run that has that role's rights, and left alone by any other. As a role that owns nothing: one call of the function per partition, each its own transaction. A `pending` detach is finalized, a marked `detached` one dropped. Answers `{ created, dropped }`. Never inside a caller's transaction. A role refused (`42501`) gets the command that ends it (`partition-refused.ts`) |
| Who may ask (`partition-function.ts`) | `security definer`, owned by the migrator, `search_path` pinned (`pg_catalog` first, `pg_temp` last, and the function's own schema between them, off it before the first lookup: it serves the tables of that schema and looks in no other), `execute` taken from `public` and given to each role that may INSERT into a registered table or into some of its columns, its owner for one, and to `x_app`. A caller with the owner's rights is believed. Any other (`current_setting('role')`, else `session_user`) names a table on the list in the function's body, or gets `X_MIGRATION_PARTITION_CHANGE`, and one it may insert into, or gets `42501`; interval, `ahead` and `retain` are the list's, and the server's clock decides which partitions are due and which expired, so no call makes one early or drops one early. `from` is refused to it (`42501`, with the call to make as the migrator) |
| Row security | a partition of a guarded table gets it enabled and forced, with no policy: read through the table it is judged by the table's, named by itself it shows nothing, unless somebody gave it a policy of its own. A partition of a partition is closed too, and one another role owns where the function may alter it. Where it may not, the due partitions are made first and the run then fails with `X_DB_ROW_SECURITY_DRIFT`, whose fix is the `alter table … owner to` (`partitionsLeftOpen`); so does a migration that calls the function. Whether the table has row security is read under the lock that made the last partition, so a run that waited for the migration closes what it made (a snapshot older than the lock is refused, `25000`: the runner and the migrations say `read committed`). The migration that gives the table its policy closes the partitions it has (`newlyGuarded`); ones an older release left open are closed by the job's next run. A rollback leaves them closed, and says so in a comment with the line that opens one: the table reads as before, and which of them were closed already is recorded nowhere |
| Names and bounds | `<table>_pYYYYMMDD` (lower bound), UTC; `week` is ISO; `to_char`, so `DateStyle`/`TimeZone` never move a bound. Retention goes by that name: a child of another name is never dropped, whoever made it. Row security, above, is every child's. One that has a due partition's name and does not hold that period is an error (`42P07`), and so is one whose detach was interrupted (`55000`, with the statements that hang it in again) |
| Snapshot | the parent records `partitioned: true` and `partitionInterval` (snapshot only, never read off the catalog) |
| Refusals | `X_MIGRATION_PARTITION_CHANGE`: from `x db gen` when a recorded partitioned table loses `partitionBy` (`partitionDropped`), from the function at migrate time when it meets a plain table (adoption on a table the hand recipe already partitioned passes) |
| Interval change | refused by `x db gen` with `X_MIGRATION_PARTITION_CHANGE` (`partitionRewidened`): the snapshot records `partitionInterval` (parsed back by `parseSnapshot`), and partitions of another width would overlap |
| No default partition | by decision: a default partition forbids `detach … concurrently`, and creating a month it holds rows for scans and moves them under ACCESS EXCLUSIVE. A row past every partition is `23514`; `ahead` is the scheduler-outage budget |

Proof: `generate-partition-fixture.ts`, on PGlite (`generate-partition-embedded.test.ts`) and Postgres (`generate-partition.live.test.ts`); a reader holding the parent: `generate-partition-lock.live.test.ts`; the sidecar round trip: `generate-partition-sidecar.test.ts`; what the serving role can get out of the function: `partition-security-fixture.ts`, on both engines; `set role`, a pooler, runs at once, other owners, a role that may create in the schema: `partition-roles.live.test.ts`; an app with the older function: `partition-written.test.ts`.

## The schema dump

**Imported from `@ultimat3/db/schema-dump`, never from the barrel** (23.0.0): `introspectCatalog`,
`emptyCatalog`, the `Catalog*` types, `calendarPartitions`, `renderSchemaDump`, `loadSchemaDump`, `compareSchemaDump`,
`reloadDifferences`, `schemaDumpDrift`, `schemaDumpDifferenceOf` and `unexpectedObjects`. Three
callers run them — `x db gen`, `x db migrate`, the gate's `drift` step — and `@ultimat3/db` is in
every role's boot graph, where these ten modules served nothing. `schema-dump-entry.test.ts` holds
both halves: the barrel evaluates none of them, and no name has two homes.

`renderSchemaDump(await introspectCatalog({ client }))` is the schema as files: one directory per
object kind, numbered in the order a database is built in, one file per named object.

| Directory | Holds |
|---|---|
| `01_extensions/` | `create extension if not exists` — never `plpgsql` |
| `02_types/` | enums, domains |
| `03_sequences/` | sequences no column owns |
| `04_tables/` | the table; a `serial` column's sequence before it and its ownership after; `replica identity full` |
| `05_indexes/` | per table, indexes no constraint backs; `replica identity using index` |
| `06_foreign_keys/` | per table, `alter table … add constraint` |
| `07_views/` | views; a materialized view with its indexes |
| `08_functions/` | per name, overloads together |
| `09_triggers/` | per table |
| `10_policies/` | per table, `enable`, `force`, its policies |
| `11_partitions/` | per table `partitionBy`'s function maintains, the call that makes its partitions |

- An object whose owner — its table, else itself — starts with `x_` goes to a `framework/` twin of
  the same layout. The rule is `FRAMEWORK_TABLE_PREFIX`, the one `appTables()` already holds.
- Postgres' own spellings (`format_type`, `pg_get_expr`, `pg_get_*def`), so a loaded dump renders
  the same bytes. Sorted in JS, never by `order by`: a name's order follows the server's collation.
- No timestamp, version, owner or grant. Every sequence option is written, defaults included.
- A name becomes a file name with everything outside `[A-Za-z0-9_-]` percent-encoded.
- A file over 500 lines (`SCHEMA_DUMP_MAX_LINES`, the `filesize` ceiling) is split `<name>.1.sql`, `<name>.2.sql`;
  `loadSchemaDump()` joins the parts in numeric order.
- A partitioned table is rendered with `partition by`, each partition `partition of … for values` in
  its root's file, parent first (`partition-order.ts`); a partition's attached indexes, cloned keys
  and cloned triggers are not, the parent's recreate them. `As of 2026-11-06`.
- What the calendar made is left out, `As of 2027-01-01`. `calendarPartitions({ client, catalog, migrations })` asks a
  SCRATCH database which partitions the call in `11_partitions/` makes again just as they are: it drops each, makes
  the call, compares, and undoes it, then makes the call once more with all that stays in place: refused there, the dump
  has every partition and no call (`calendar-partitions.ts`). Anything else stays, and so does a partition a migration
  names. Hand the answer to `renderSchemaDump(catalog, { calendar })`; without it every partition is rendered. An app
  that has the function of 33.3 or older alone keeps them all: that one holds no list of its tables.
- Row security is `10_policies/<table>.sql`: `enable`, `force`, then each policy with every clause
  (`catalog-policies.ts`, `schema-dump-policies.ts`). `As of 2026-11-06`.
- What cannot be spelled — inheritance children, foreign tables, composite and range types,
  aggregates, a policy on a relation the dump does not create, rules, extended statistics,
  a column's non-default `storage`, a materialized view created `with no data`, and a trigger on
  a relation the dump does not create — is named in `unrendered.sql` as comments.
- A generated column is spelled `stored` or `virtual` (Postgres 18), as `attgenerated` says.

`loadSchemaDump()` runs kind by kind, the framework twin first, each file in a savepoint. A file
refused with `42P01`, `42883` or `42704` — "not created yet" — is retried after the rest; a pass
that loads nothing ends with `X_SCHEMA_DUMP_DRIFT` naming the file.

**Not the snapshot.** `<id>.snapshot.json` is `x db gen`'s diff base, in the entity's vocabulary:
both sides of that diff are generator spellings. The dump is what the database holds, in SQL:
both sides of ITS comparison are catalog spellings. Neither can be compared with the other.

Which engine, where the files live, when they are written and what holds them is `@ultimat3/cli`'s
(`x db gen`, `x db migrate`, the `drift` step). This package renders, loads and compares.

## The embedded database

No `DATABASE_URL` means no Docker: `pgliteClient()` runs Postgres as WASM inside this
process. The module is resolved on the first statement, never at import, so an image that only
ever talks to a managed Postgres never loads it.

```ts
import { branchPglite, pgliteClient, pgliteDataDir, setDbClient } from '@ultimat3/db';

declare const services: { readonly db: { readonly url: string } };

const dev = pgliteClient({ dataDir: pgliteDataDir(services.db.url) });  // or memory://
await dev.ping();                                       // pay the ~3s boot before serving
setDbClient(dev);

const branch = await branchPglite('feature_x', { from: '.x/pgdata' });
setDbClient(pgliteClient({ dataDir: branch.dataDir }));
```

PGlite has no `CREATE DATABASE ... TEMPLATE`, so `branchPglite()` copies the data directory —
close the source first, and expect `X_NOT_IMPLEMENTED` on `memory://`, which has no directory to
copy. Branch names go through the same `assertBranchName()` as the Postgres path: here the name
lands in a filesystem path, so an unvalidated one is traversal rather than a typo.

### One session, so callers take turns

Embedded Postgres is a single session, not a pool. `pgliteClient()` is therefore
`ReservableClient`: `withTransaction()` and `readOnlyQuery()` pin it, and every other statement
waits for its turn. Without that pin two concurrent units of work each run `BEGIN` on the same
connection — the second `COMMIT` commits the first's rows and the first `ROLLBACK` finds no
transaction left to undo.

| On a pooled server | Embedded, on one session |
|---|---|
| concurrent transactions run side by side | they run consecutively; throughput is one at a time |
| a statement outside a transaction gets its own connection | it waits for the open transaction to finish |
| `enqueue(input, { outbox: false })` inside a transaction survives its rollback | it joins that transaction, and rolls back with it |

The last row is the one divergence a second connection would remove and PGlite cannot: a statement
issued *inside* an open transaction's scope runs immediately rather than waiting for a turn that
scope is already holding, because waiting would be a deadlock with no error to explain it.

## Bulk load: `copyIn`

`As of 2026-11-11`. `postgresClient().copyIn(target, rows)`, `target` a parameterless
`copy <table> (<columns>) from stdin` built with `identifier()`/`join()`, streams `rows` (each the
column list's values, in order) through `Bun.SQL`'s `writable()` in the text format and resolves with the server's count. One statement: all or nothing. `copy-in.ts`;
`copy-in.live.test.ts`. 100k rows × 4 columns: ~0.5 s against ~1.9 s for the same rows as
chunked `insert`s (loopback, Postgres 17, a loaded box).

| Case | |
|---|---|
| a cell | encoded as the bound parameter would be: `\N` for null, ISO instant for a `Date`, bytea hex, an array literal; a plain object is `X_SQL_UNSAFE` and the stream aborts — nothing stored |
| the target | exactly `copy <ident>[.<ident>] (<ident>, …) from stdin`, no `;`, no value — anything else (`to program`, a file path, a second statement) is `X_SQL_UNSAFE` before any send |
| the caller's `rows` iterator throws | `X_INVARIANT` naming the throw; the stream aborts, nothing stored, a pin stays usable (never `X_DB_UNAVAILABLE`) |
| a server refusal (`23505`, `22P02`, …) | typed by SQLSTATE like any statement; the connection stays usable |
| a pin (`reserve()`), a `DbTx` | the copy is that transaction's, under the pin's deadline, rolled back with it |
| the replica router | forwarded to the primary, and the `withReplicaReads` scope is marked written |
| `canCopyIn(client)` | `false` for PGlite and a fake, and whenever a row-security settings provider is INSTALLED, tenant in scope or not: Postgres refuses `COPY FROM` under RLS (`0A000`). Callers fall back to `insert` |

## A pooled read stops when its caller does

`As of 2026-11-09`. A `select` sent on the pool, in flight when the ambient `ctx.signal` aborts, is
cancelled on the SERVER (`Bun.SQL`'s `cancel()`, `57014`) and its connection goes back at once —
before, a hung-up caller held it until `statement_timeout`, so firing requests and disconnecting
emptied the pool past any rate limit. `statement-cancel.ts`; `statement-cancel.live.test.ts`.

| Case | |
|---|---|
| a pooled `select`, abort while it runs | cancelled. A client hang-up throws `X_ABORTED`; a coded reason (`X_TIMEOUT`, a job's) is thrown as itself |
| a write (`insert`/`update`/…, or a `with` that may hide one) | never cancelled: a click followed by a navigation must keep landing |
| any statement on a pin (`withTransaction`, `readOnlyQuery`) | never cancelled here: aborting the statement aborts the transaction, which `transaction-guard.ts` decides |
| a statement sent after the abort | sent as before: a job's settle and a fenced write go out past it on purpose |
| no context, or PGlite | nothing to cancel: in-process, one session |

## Pool sizing by role

`ROLE` picks the profile — a `worker` draining a queue must not size like a `web` process.

| Role | max | statement timeout | idle timeout | lock timeout | acquire timeout |
|---|---|---|---|---|---|
| `web` | 20 | 10s | 30s | none | 5s |
| `sync` | 10 | 10s | 60s | none | 5s |
| `worker` | 11 (slots + 3) | 120s | 30s | none | 10s |
| `scheduler` | 2 | 15s | 60s | none | 10s |
| `migrate` | 1 | none | 10s | 3s | none |
| `replicator` | 4 | none | 60s | none | none |

The statement timeout is pinned per connection via libpq `options=-c statement_timeout=`, and it
does reach the backend: `client.live.test.ts` asserts `current_setting('statement_timeout')`, which
is the only reading a DSN test cannot fake. `Bun.SQL` is reached lazily, so importing this package
never opens a socket.

**That setting is MERGED into the operator's own `options`, never assigned over them** (`As of
2026-08`). `?options=-c search_path=app` in `DATABASE_URL` survives on every role, and the role's
`statement_timeout` is appended to it; if the URL sets `statement_timeout` itself, the **role
wins** — it is a bound the pool is sized around — and every other flag is kept. It is emitted for
all six roles, `migrate`'s and `replicator`'s `0` included: `0` is "this role may take as long as
it takes", and left unsaid a server-side `alter database … set statement_timeout` would kill the
one role that has to outlive it. Before this, `set` replaced the whole value and only on the roles
with a non-zero timeout, so a `search_path` survived on `migrate` and vanished on `web` — the role
that runs the migrations and the role that serves the traffic reading different schemas.

**`DATABASE_POOLER=session|transaction` names a pooler in the path** (`As of 2026-11-02`):
`postgresClient({ env })` reads it, with `ROLE` and, absent a `url`, `DATABASE_URL`, from that one
environment (`process.env` when absent); `client.pooler` is the answer everything after asks.
Behind a pooler the unanswered-statement deadline grows by `poolerWaitMs` (default
`POOLER_WAIT_MS`, 120 s, PgBouncer's `query_wait_timeout`): the server's bound starts only once
the pooler assigns a backend, so a saturated pooler is not a dead path. Set, neither bound is sent as `options`, the operator's own
stay and an empty one is not emitted; the bounds become `alter role`
([`docs/ops/04-datastores.md`](../../docs/ops/04-datastores.md#pooling-and-the-trap-under-it)).
`statementBound(client)` reads both as the session does, `{ applied, expected }` per setting, in ms.

**`idleInTransactionMs`** (`As of 2026-11-02`) is sent as `idle_in_transaction_session_timeout`
beside the statement bound: `web`, `sync` 30 s, `worker`, `scheduler` 120 s, `migrate`, `replicator`
0. Past it the server closes the transaction, `X_DB_STATEMENT_FAILED` with `sqlState: '25P03'`.

**`DATABASE_POOL_MAX` overrides `max`** (`As of 2026-08`), and it is the only pool knob an operator
can turn without shipping an image — 400 `web` pods × the frozen `max: 20` is 8,000 backends. A
value that is not a positive integer refuses at boot rather than falling back.

**A worker's pool is its job slots plus `WORKER_POOL_RESERVE` (3)** (`As of 2026-12`): the
registry announce, the lease heartbeat and the outbox claim each need a connection while every
slot is busy. The table's 11 is core's `JOBS_CONCURRENCY_DEFAULT` (8) + 3; set independently at 8
until then, a full worker starved all three (`X_DB_POOL_EXHAUSTED`, then
`jobs.worker.announce-failed`). `workerPoolFor({ slots })` (`pool-worker.ts`) is the boot's sizing:
unset `DATABASE_POOL_MAX` → `slots + 3`; set below it → the operator's number is kept and one
`db.pool.below_concurrency` warning is logged with `X_DB_POOL_BELOW_CONCURRENCY` and
`export DATABASE_POOL_MAX=<slots + 3>` — never a refusal, the database may have no room for more.
`workerPoolMax(slots)` and `poolBelowConcurrency(max, slots)` are the two pure halves.
In a supervised child (`ULTIMATE_PROCESSES`), the fix names the container's total: the least
`DATABASE_POOL_MAX` whose even split covers every child's slots + 3 (`workerPoolFor({ container })`).
**`client.grow(max)` raises a pool, never lowers it**: the pool in place drains within the role's
`drainTimeoutMs`, LISTEN moves over, and the next statement opens the larger one. A worker whose
pool the framework sized (`DATABASE_POOL_MAX` unset, no supervisor) grows at its start to the
slots its registered jobs' queues add (`db.pool.grown`) — one pool only: a primary and replica pair
(`DATABASE_REPLICA_URL`) or PGlite has no `grow`, so it stays at the size the boot built; a number
the operator set is only warned.
`worker-pool.live.test.ts` (`@ultimat3/jobs`) holds 8 slots and runs the three through a barrier.

<a id="a-quarter-of-a-serving-pool-reads-in-one-round-trip"></a>
**A quarter of a serving pool reads in one round trip** (`As of 2026-12-25`), with
`database.rowSecurity`. Without it one bare read is three: `BEGIN` with the tenant, the read,
`COMMIT`. `Bun.SQL` sends statements together only on a connection that prepares them, so
`client.keepForFramedReads()` splits the pool: `web` at 20 is 15 as before and 5 that prepare. The
server still sees at most `max`.

| | |
|---|---|
| who is split | `web` and `sync`, from `max: 8` up, with no `DATABASE_POOLER`. A worker is not: its pool is exactly its slots and `WORKER_POOL_RESERVE` |
| when a read goes there | one of the connections is free (it never waits for one) and the text was read twice per connection since the last quiet `idleTimeoutMs`: its first use on a connection is seven round trips |
| a migration under a warm connection | Postgres refuses the changed plan (`0A000`, by the routine that raises it) before the read runs, and it is sent once more in three messages. Nobody sees it |
| the plan | made for each read's own values (`plan_cache_mode = force_custom_plan`), as for the unnamed statements beside it: one tenant's plan is never another's |
| a refusal | the caller's. The answer to `COMMIT` says the transaction ended; without one the connections are closed, never handed on |

**`acquireTimeoutMs` bounds a plain statement and `reserve()` alike** (`As of 2026-11-02`, for the
statement), because queueing turns exhaustion into a hang: `/readyz`'s `select 1` joins the same
queue, the kubelet kills the pod, and the replacement inherits the same saturated database. 0 waits,
which is what a run-once role wants. `max` is one count in front of `Bun.SQL`, FIFO: a statement holds
a slot until it settles, a pin until it is released, and a statement on a pin takes none. A `reserve()`
that has its slot and gets no connection in that time says so (the database accepted none), and not
that the pool is full: a larger `DATABASE_POOL_MAX` opens more of the same.

**A statement nobody answers replaces the pool** (`As of 2026-11-02`). `statement_timeout` is the
server's, so it cannot fire when the server or the path is gone, and the kernel's retransmit window is
about 15 minutes. A statement unanswered past `statementTimeoutMs` + 5 s is `X_DB_UNAVAILABLE`,
its cause naming the bound and the statement; an autocommit write may have landed. The old pool closes
in the background (`db.pool.retired`, at error), the next statement opens a new one, a statement still
queued moves to it unsent, and a `LISTEN` is dialled again, `onListening` firing as on any re-dial.
`statementTimeoutMs: 0` has no deadline. **A statement on a pin — a transaction's — is bound the same
way** (`As of 2026-11-06`), against the `statement_timeout` in force on that connection: the role's,
until a `set_config('statement_timeout', …)` or `SET [LOCAL] statement_timeout` it answered moves it
(`0`: no deadline), and the role's again after `COMMIT`/`ROLLBACK`. After a miss the pin sends nothing
more: its `ROLLBACK` is refused `X_DB_UNAVAILABLE` at once rather than waiting out a second bound, and
a missed `COMMIT` is `X_DB_COMMIT_UNKNOWN`. `X_DB_UNAVAILABLE` is unclassified for retry, so a job worker re-runs the
attempt: a write that landed runs again, at least once, as every job. `reserve()`'s two waits share one
`acquireTimeoutMs`. The cost is one unref'd 1 s
timer per pool while statements are in flight, and a set insert and delete per statement: measured
2026-11-02 on Postgres, 20,000 sends a side, `max: 4`, p50 216-268 µs against 227-258 µs before, inside
the noise.

**A pool on a demoted primary moves by itself** (`As of 2026-12-30`, `pool-failover.ts`). After a
failover the old node comes back as a standby on the same address. It answers every read, `/readyz`
included, and refuses every write (`25006`), and a pool that dialled it in between kept it until a
restart. A refused write now asks that server `pg_is_in_recovery()`, behind the caller's back; a
standby's pool is replaced as `grow` replaces one, its work finishing on the old connections
(`db.pool.moved_off_standby`, at warn), the framed reads' part with it. At most once per 5 s, so an
address that still leads to the old node costs one new pool per 5 s and no storm. The refused write
itself is the caller's to repeat. A write refused by a read-only transaction or role moves nothing,
and neither does one on the replica of `replicatedClient()`. Meanwhile connections add up: a replaced
pool keeps its own until its work is done, `drainTimeoutMs` at most, so a worker may hold 4 × `max`
(15 s) and any other role 2 × `max` (5 s). Two things no refused write tells of:

| | |
|---|---|
| framed reads (`keepForFramedReads()`) | they only read, so nothing refuses them. The settings statement each one sends asks `pg_is_in_recovery()` too (no message more, no cost to measure), and where the POOL meets a primary they move to it (`db.prepared_reads_moved`, at warn), asked at most every 5 s. Where the pool stands on that standby too, one connection is dialled to ask where the address leads by now, at most every 30 s, and both move once it leads to a primary. That connection is closed after 5 s without an answer. An app that reads a standby on purpose pays that one dial and keeps its connections; the replica of `replicatedClient()` is not asked |
| a `LISTEN` | the driver re-dials a lost session once, then repeats `LISTEN` on that connection for good, and a standby refuses it (`cannot execute LISTEN during recovery`). The client holds one more channel of its own on that connection and, after a connection was lost, sends itself a notification through the pool: a quiet session that hears it stays, one that does not within 10 s is dialled again, each attempt a new connection, 1 s doubling to 30 s apart. Where the sessions do not end within 1 s, as on a connection that went silent while one more was being dialled on it, the pool is replaced with them (`db.listen.connection_left`, at warn): the driver dials no second `LISTEN` connection beside it, and the kernel gives a silent peer up after minutes. What the old connection still brings is not delivered. `As of 2027-01` it also finds out by itself that the connection went silent, which the driver does not say: a minute after a statement of this client it looks whether any notification came since the last look, and where none did it asks as after a loss. So a silent session is heard again some 70 s after the next statement. A client that sends nothing asks nothing, and a Postgres that sleeps when nobody uses it is not kept awake; a statement to the read replica is none of this client's. Behind a declared transaction pooler there is no look, and on a path that never carried a notification there are two |

A process that only ever reads, and not through framed reads, is still not told, and reads old rows
until it writes once.

**`lockTimeoutMs` bounds a *wait*, never the work.** `alter table … add column` takes `ACCESS
EXCLUSIVE`; a long `SELECT` holding `ACCESS SHARE` makes it queue, and Postgres' lock queue is FIFO,
so every later query on that table queues behind the ALTER. `migrate` runs `statement_timeout = 0`,
so nothing else would ever end that wait. `migrate()` emits it as `SET LOCAL lock_timeout` inside
each migration's own transaction — it reverts at COMMIT, so a DDL value never leaks onto the session
the ledger insert runs on.

## `LISTEN` on a session of its own

A pooled statement cannot hold a subscription: the next one runs on another connection. Both
clients hold ONE session beside the pool for it.

```ts
import { postgresClient } from '@ultimat3/db';

const client = postgresClient({ url: 'postgres://localhost:5432/app_test' });
const subscription = await client.listen(
  'x_jobs_wake',
  (payload) => console.log('notified', payload),
  () => console.log('listening'), // again after every re-dial
);
await subscription.unlisten();
```

| Fact | Detail |
|---|---|
| the session | `Bun.SQL.listen` on the pooled client — outside `max`, untouched by `idleTimeout`, ended by `unlisten()` or `close()`; PGlite's own `listen` on the embedded one. Every channel a client listens on shares it |
| `onListening` | fires each time the subscription is (re-)established. The driver re-dials a session that died, and what was notified in between is LOST — re-read the source of truth there |
| the channel | a lower-case identifier of at most 63 characters, refused otherwise before a driver sees it |
| a transaction-pooling proxy | `listen()` resolves and nothing is ever delivered. Only a notification that arrives proves the path |
| `canListen(client)` | `true` for both shipped clients. `false` for a replicated pair — listen on the primary it was built from, as the boot does |

The framework has two callers: `@ultimat3/jobs`' `startQueueWake` on a worker, and with row security on
`watchRowSecurityReach` in every serving role, except behind `DATABASE_POOLER=transaction`. So each process of such
an app holds one session beside its pool, a worker too: both are channels of one client.

## Migrations

`As of 2026-11-02`: **a foreign key on a live table** is written to the deferred step (`not valid`, then `validate constraint`, an old key held until the contract phase), **a CHECK** `not valid` in the transaction with its validate deferred, **a column drop** takes two releases (`retired`, `X_MIGRATION_ROLLING_UNSAFE`), and **`migrate()` / `rollback()` send it again** (a transactional step whole, a `-- transaction: false` step per statement) when `lock_timeout` fires (`lockRetries`, default 5). The user-facing page: `wiki/Migrations-And-Backfills.md`.

**A column becoming NOT NULL is written whole** (`As of 2026-11-17`, `not-null-contract.ts`): a NOT NULL column added with no default is added nullable in the transaction, and an existing column turned NOT NULL — or that one — is contracted in the `-- transaction: false` step: `add constraint "<t>_<c>_not_null_check" check (… is not null) not valid`, `validate constraint`, `set not null` (proved from the check, no full-scan lock), the check dropped. Each file's snapshot says what its SQL leaves — the expand file records the column nullable — so a fresh database is never `changed-column`, and the next `x db gen` has nothing left to write. A NULL row stops the contract step alone (`X_DB_STATEMENT_FAILED` naming the check); backfill those rows, then `x db migrate` re-runs it. A key column owes no contract (`add primary key` makes it NOT NULL). It replaced a `-- backfill …, then: … set not null;` comment whose file recorded NOT NULL: `x db migrate` was `X_DB_DRIFT` on every database, fresh ones included.

**A declared collation** (`As of 2026-11`, `text().collate('C')`): `collate "C"` follows the type in a `create table` or `add column`, the snapshot records `collation` only when declared, and declaring or dropping it on an existing column is `alter column … type <type> collate "C"` (or `"default"`) in place, its reverse in `down`. A retype states the collation it keeps — Postgres resets it otherwise (`generate-collation.test.ts`). Drift does not read the catalog's collation, as it reads no column type.

`migrate()` takes the advisory lock by **polling** `pg_try_advisory_lock(4919202607)` every 500ms
until `lockWaitMs` (default 60s) and then throwing `X_MIGRATE_CONCURRENT` (`As of 2026-08`).
`pg_advisory_lock` has no timeout, and a predecessor OOM-killed on a partition keeps its backend —
and the lock — for hours, so a deploy hook sat inside one statement printing nothing while
`helm upgrade --wait` blocked and `backoffLimit` never fired, because a job that never finishes
never fails. It then ensures `x_migrations`
(`id, name, checksum, applied_at, app_version, duration_ms`, and `destructive` — added
`if not exists`, written at apply from `isDestructiveMigration(up)`), audits, then applies each pending
migration inside its own transaction — or, for one marked `-- transaction: false`, one
autocommitted statement at a time ([Indexes built concurrently](#indexes-built-concurrently-and-every-index-drop)).
It refuses **before applying anything** when:

- the ledger records a migration this build does not ship **and** its `app_version` differs from
  the running one — another version owns the database; or
- an applied migration's `up` SQL no longer matches its recorded checksum.

**Except a rollback** (`As of 2026-10-05`, `migrate-rollback.ts`): when every unknown ledger row
sorts after the newest migration this build ships, and this build has nothing left to apply, the
ledger is an older image rolled back onto a newer build's schema. Nothing is applied, the rows are
reported in `ahead` and logged as `ultimate migrate ledger ahead of build`; any other unknown row is
still `X_MIGRATION_CONFLICT`. A row ahead whose `destructive` bit is `true` refuses that rollback
(`X_MIGRATION_ROLLBACK_DESTRUCTIVE`, `As of 2026-11`) unless `ROLLBACK_ALLOW_DESTRUCTIVE` names it
(comma-separated ids); a `null` bit — a row applied before the ledger kept one — still warns.
`readLedger()` reads the bit through the row's JSON, so a ledger an older release created answers
`null` rather than `42703`. The refusal is the ROLLED-BACK build's code: it protects from the
release after the one that ships it.

Report (`--json`): `{ applied: [{ id, name, durationMs }], skipped: [id], durationMs, appVersion, ahead: [id] }`.

## A loop of queries that is deliberate says so

`As of 2026-08`:

```ts
import { expectedQueryLoop } from '@ultimat3/db';

interface Hit {
  readonly id: string;
}
declare function searchField(field: string, term: string): Promise<readonly Hit[]>;

export const search = (fields: readonly string[], term: string): Promise<readonly Hit[]> =>
  expectedQueryLoop('one indexed lookup per text field beats one unindexed OR', async () => {
    const hits: Hit[] = [];
    for (const field of fields) hits.push(...(await searchField(field, term)));
    return hits;
  });
```

One mechanism, and only one: no comment pragma, no config list of exempt call sites (axiom 1).
`reason` is required and non-blank — an exemption with no argument is a pragma, and the next
reader cannot tell a considered loop from a silenced one.

| | |
|---|---|
| Scope | core's `asyncContext<string>('the expected-loop reason')`, never a `new AsyncLocalStorage` here: it survives every `await` at any depth, and two loops running at once never read each other. Nesting keeps the innermost reason |
| What it carries | `DbStatementEvent.expected`, stamped by both funnels at settle time — a diagnostic judging a whole request runs after every scope in it closed |
| What it suppresses | a **verdict**, never a statement. The SQL is still sent, still observed, still a span: only the thing that warns is told the author already answered |
| What it costs | nothing without a diagnostic — the reason is read only while `db.statement` has a subscriber |

The framework's own deliberate loops declare themselves at source: `migrate()` and `rollback()`
(one transaction per migration, so a failure leaves an exact ledger) and `@ultimat3/admin`'s
cross-entity search (one indexed lookup per text field).

**Every ambient scope in this package opens through `asyncContext<T>(subject)` from
`@ultimat3/core`** — the transaction store, the attribution pair and this reason — and none of the
three constructs an `AsyncLocalStorage`, `As of 2026-08`. What changed is what a browser bundle
does with these three modules: a bundler stubs `node:async_hooks` to `{}`, so the module-scope `new`
threw `TypeError: undefined is not a constructor` at module **evaluation** — before a line of app
code ran, and taking every importer of the file with it. Now the module evaluates, a read answers
`undefined` (nothing is in flight in a browser, so that is the true answer), and a write throws
`X_ASYNC_CONTEXT_UNAVAILABLE` naming the scope it could not open. A server saves no allocation —
the store is built on the first `get()` **or** `run()`, so a read constructs it too. What the
laziness costs is nothing observable: `getStore()` outside a scope answers `undefined` whether the
storage was ever constructed or not. Not a claim that the whole package
bundles: `pglite-branch.ts` imports `node:fs/promises`, which is a separate question.

The rule is a **build error**, not a convention: `scripts/async-context-guard.ts` refuses a
`new AsyncLocalStorage` — and the import that binds the class, aliased or namespaced — anywhere but
`packages/core/src/async-context.ts`, and `scripts/async-context-guard.test.ts` runs it over the
tree in the gate's `unit` step.

## A statement knows who compiled it

`As of 2026-08`: `DbStatementEvent.attribution` is no longer always `undefined`.

```ts
import { type DbClient, sql, withStatementAttribution } from '@ultimat3/db';

export const membersByIds = (client: DbClient, ids: readonly string[]) =>
  withStatementAttribution('members', 'findById', () =>
    client.query(sql`select * from members where id = any(${ids})`),
  );
```

| | |
|---|---|
| Scope | core's `asyncContext<StatementAttribution>()`, `expectedQueryLoop()`'s own shape: it survives every `await` at any depth, and nesting keeps the innermost pair |
| What it carries | `DbStatementEvent.attribution`, stamped by both funnels at settle time, next to `expected` |
| Producer | `@ultimat3/entity`'s `postgresRepo` — the last caller that still knows the entity and the operation once the SQL exists |
| What it costs | nothing unsubscribed — `subscribed('db.statement')` is read first, and with no subscriber `fn` runs directly; no scope entered, no object allocated |

Hand-written SQL, a migration, a health probe, `x db` commands and `@ultimat3/jobs`' own queue
statements still carry no `attribution` — nothing above them knows an entity to name, so the field
is optional and a detector must fall back to the statement text either way.

## Error codes

Every driver failure is typed by the **SQLSTATE the server sent**, `As of 2026-08`. The state was
always on the error and nothing read it, so a `23505` from two clicks racing a signup answered
"cannot reach the database" and paged on-call for an outage that never happened. The table
(`sqlstate.ts`) is closed; everything outside it is still `X_DB_UNAVAILABLE`, unchanged.

**Four of them carry `retry: "retryable"` in `--json`, `As of 2026-08-23`** — `DB_ERROR_RETRY`:
`X_DB_SERIALIZATION_FAILURE`, `X_DB_LOCK_TIMEOUT`, `X_DB_POOL_EXHAUSTED`, `X_MIGRATE_CONCURRENT`.
Each is a resource that frees, so the same call has a real chance of a different answer with no edit
in between. Everything else keeps core's fail-closed `terminal`, and is deliberately left
UNREGISTERED rather than registered as terminal: `@ultimat3/jobs` dead-letters a registered
`terminal` on attempt 1, so classifying `X_DB_UNAVAILABLE` that way would dead-letter every in-flight
job the moment Postgres fails over.

| Code | Meaning |
|---|---|
| `X_DB_UNAVAILABLE` | no reachable database, or a SQLSTATE the table does not name; `fix:` names `DATABASE_URL` |
| `X_DB_UNIQUE_VIOLATION` | `23505` — `fix:` names `upsertAll(rows, { onConflict: [...] })` and the constraint the server named |
| `X_DB_FOREIGN_KEY_VIOLATION` | `23503` |
| `X_DB_SERIALIZATION_FAILURE` | `40001` / `40P01`, and an exhausted `withTransaction(fn, { retry: n })` budget |
| `X_DB_TRANSACTION_ABORTED` | a statement failed inside a transaction and its error was caught; the server rolled the unit of work back. Also any `COMMIT` answered with the tag `ROLLBACK`, and a nested scope that failed once the one around it was released |
| `X_DB_COMMIT_UNKNOWN` | `COMMIT` was sent and the connection failed before the answer: durable or rolled back, unknowable from here |
| `X_DB_SIBLING_SCOPE_TIMEOUT` | a nested `withTransaction` waited past `siblingWaitMs` for a sibling scope that never finished |
| `X_DB_TENANT_CHANGED` | a nested `withTransaction` was opened for another tenant than the outermost one. Logged in 33.x, thrown from 34.0.0 |
| `X_DB_STATEMENT_TIMEOUT` | `57014` — the statement ran past `statement_timeout` |
| `X_DB_LOCK_TIMEOUT` | `55P03` — it waited past `lock_timeout` for a lock it never got; `migrate()` raises it only once `lockRetries` are spent |
| `X_MIGRATION_ROLLING_UNSAFE` | a drop or rename the previous release would still read, from `x db gen`, the `drift` rail past `rollingSince`, or `migrate()` with a retire and its drop both pending in production |
| `X_DB_POOL_EXHAUSTED` | `53300` / `53200`, or a statement or `reserve()` past `acquireTimeoutMs` |
| `X_DB_POOL_BELOW_CONCURRENCY` | logged, never thrown: a worker's `DATABASE_POOL_MAX` below its job slots + 3 |
| `X_DB_DRIFT` | live schema differs from migrations |
| `X_MIGRATION_CONFLICT` | ledger app-version fence or checksum mismatch — never for rows that are all newer than the build (a rollback). A mismatch's fix restores the file: `git log -- packages/db/migrations/<id>.sql`, then `git checkout <rev> -- …` the revision whose checksum the ledger names, then `x db gen "<change>"` |
| `X_MIGRATE_CONCURRENT` | another migrator still held the lock when the wait ran out |
| `X_MIGRATION_IRREVERSIBLE` | generated `down` would lose data |
| `X_SQL_UNSAFE` | non-bindable interpolation, or an unsafe identifier/branch name |
| `X_BRANCH_EXISTS` | branch database already exists (or is the connected one) |
| `X_SCHEMA_DUMP_DRIFT` | the committed schema dump is not what the migrations produce, or does not load back |
| `X_NOT_IMPLEMENTED` | branching an in-memory PGlite — a copy needs a directory |
| `X_ENV_MISSING` | core's — `DATABASE_POOL_MAX` is set to something that is not a positive integer, or `DATABASE_POOLER` to something that is neither `session` nor `transaction` |
| `X_DB_POOLER_OPTIONS_REFUSED` | `08P01` with `unsupported startup parameter`: a pooler refused the libpq `options`. `DATABASE_POOLER`, then `alter role` |
| `X_DB_POOLER_SESSION_REQUIRED` | `migrate` or `replicator` under `DATABASE_POOLER=transaction`, before a socket |
| `X_DB_STATEMENT_BOUND_LOST` | a report, never thrown by a statement: `lostStatementBound(statementBound(client), role, pooler)` |

```bash
x db migrate --json
x db gen "add publish_at"
x db branch list --json
x db branch create feature_x
x db branch delete feature_x
```

**Drift has no subcommand of its own.** The database half runs *inside* `x db migrate`, which calls
`checkDrift()` on the connection it already holds and exits non-zero on a difference; the source
half is the `drift` step of `x verify`, which hashes entity source against what `x db gen` recorded
and opens no database. Two questions, two owners, and no `drift` subcommand under `x db` — the
`DB_SUBCOMMANDS` set is `gen`, `migrate`, `reset`, `studio`, `branch`, `backfill`.

### Error classes

Every error class `src/index.ts` exports, for `instanceof` inside one process. Across a wire or
a job boundary the class is gone and the `code` is what survives — match on that.

| Class | Code | Declared in |
|---|---|---|
| `DbError` | any `DbErrorCode` — `DB_ERROR_CODES`, including the SQLSTATE codes a driver error maps to (`DB_SQLSTATE_CODES`) | `src/errors.ts` |

## Supporting exports

`As of 2026-11-02`.

| Name | What |
|---|---|
| `unretiredColumnsIn(up)` | the columns this `up` takes back, as `columnKey`: a retire before it earns no later drop |
| `RollingUnsafeKind` | `'drop-column'`, `'rename-column'` or `'rename-table'`: the closed list |
| `RollingUnsafeStatement` | one finding of `rollingUnsafeStatements`, carrying its `kind` |
