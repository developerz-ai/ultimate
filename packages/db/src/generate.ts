// Single responsibility: turn an entity snapshot into a timestamped, reversible migration.
// `db` is tier 1 and cannot import `@ultimat3/entity`, so the snapshot arrives as a parameter —
// the CLI passes `describeEntities()` and the types below mirror `EntityDescription` field for
// field. Every generated migration must be reversible; a drop that loses data refuses instead.

import { systemClock } from '@ultimat3/core';
import { checkClauses, checkPlan } from './check-ddl';
import { alterColumnInPlace, retypeOverDefault, typeClause, wantedDefault } from './column-alter';
import { defaultExpression } from './column-default';
import { admitRebuilds, dropColumns } from './column-drop';
import { renameColumns } from './column-rename';
import { emptyConcurrentPlan } from './concurrent-plan';
import { asksToRename, dropOrder, tableDropRefusal } from './drop-order';
import type { ColumnDescriptionLike, EntityDescriptionLike } from './entity-shape';
import { type ConstraintPlans, foreignKeyPlan, type Plan } from './foreign-key-plan';
import { appendOnlyBackfillRefused, appendOnlyPlan } from './generate-append-only';
import { partitionByClause, partitionPlan } from './generate-partition';
import { type RowSecurityOption, rowSecurityInput } from './generate-row-security';
import { snapshotOf } from './generate-snapshot';
import { assembleSteps } from './generate-steps';
import { recordTriggers, triggerPlan } from './generate-triggers';
import { splitViews, viewPlan } from './generate-view';
import type { Regeneration } from './generated-column';
import { generatedClause, isGenerated, regenerate } from './generated-column';
import { createIndex, impliedByColumnClause } from './index-ddl';
import { extensionStatements } from './index-extension';
import { freeMovedNames } from './index-name-moved';
import { indexPlan } from './index-plan';
import { keysUnderIndexes } from './index-under-key';
import {
  type ColumnDescription,
  findTable,
  type SchemaDescription,
  type TableDescription,
} from './introspect';
import { declaredIndexes } from './invariant-ddl';
import {
  beforeContract,
  type ContractedColumn,
  contractNotNull,
  type NotNullContracts,
} from './not-null-contract';
import { addChangedKey, dropChangedKey } from './primary-key';
import type { ReplicaIdentityInput } from './replica-identity';
import { replicaIdentityFullAfter, replicaIdentityPlan } from './replica-identity';
import { recordRetired, retirePlan } from './retired';
import type { MovedAside } from './retype-dependents';
import { moveDependentsAside } from './retype-dependents';
import { moveKeysAside, retypedColumns, retypedIn } from './retype-keys';
import {
  movePolicies,
  newlyGuarded,
  ownPolicies,
  renewPolicies,
  rowSecurityAfter,
  rowSecurityPlan,
  schemaLockdown,
} from './row-security-plan';
import { withSameTenantIndexes } from './same-tenant';
import { identifier } from './sql';
import { sqlType } from './sql-type';
import { type UnrenderedDeclaration, unrenderedOf } from './unrendered';

function columnClause(column: ColumnDescriptionLike): string {
  // The generation clause sits directly after the type, and `generatedClause` refuses the pairs
  // Postgres has no column for. Every other part below is unchanged and unreachable for a
  // generated column: it may carry no default, and `hasDefault` is what the refusal reads.
  //
  // Through `identifier`, never `"${…}"`: the name arrives from a projection this package cannot
  // typecheck and a name that closes its own quote produced a real `drop table` through
  // `generateMigration` once already. It is also what makes an unrendered report safe to write
  // into a `--` comment, since generation refuses the dangerous name before the comment exists.
  const parts = [identifier(column.column).text, `${typeClause(column)}${generatedClause(column)}`];
  const expression = defaultExpression(column);
  if (expression !== null) parts.push(`default ${expression}`);
  if (column.notNull) parts.push('not null');
  if (column.unique && !column.primaryKey) parts.push('unique');
  // No `check` clause — written here it was ANONYMOUS and reached `create table` alone, so
  // regenerating dropped the value set `enumerated()` declares; `check-ddl.ts` owns every CHECK now.
  // No `references` clause either: a foreign key is `alter table … add constraint`, emitted after
  // every table exists (`foreignKeyPlan`) — inline it must point at a table that already exists, and
  // entity registration order is the app's import order, which says nothing about that.
  return parts.join(' ');
}

function createTable(entity: EntityDescriptionLike): readonly string[] {
  const clauses = entity.columns.map(columnClause);
  if (entity.primaryKey.length > 0) {
    const key = entity.primaryKey.map((column) => identifier(column).text).join(', ');
    clauses.push(`primary key (${key})`);
  }
  // After the key, so a table declaring no invariant emits the statement it always emitted.
  clauses.push(...checkClauses(entity));
  const by = entity.partition === undefined ? '' : partitionByClause(entity.partition);
  const statements = [
    `create table ${identifier(entity.table).text} (\n  ${clauses.join(',\n  ')}\n)${by};`,
  ];
  // Every column of a new table carries its own clause, so every `unique` one brings its index.
  const added = new Set(entity.columns.map((column) => column.column));
  for (const index of declaredIndexes(entity)) {
    if (impliedByColumnClause(entity, index, added)) continue;
    statements.push(createIndex(entity.table, index));
  }
  return statements;
}

/**
 * Skipping an existing column by name alone missed the type moving under it: a table created
 * while money's currency was bare `char` keeps `char(1)` and rejects every ISO 4217 code, yet the
 * snapshot this run records claims `char(3)` — two claims with no statement between them. Both
 * sides are generated spellings (`current` is a previous migration's own snapshot), so any
 * difference is a real kind change, not a catalog alias.
 *
 * The ALTER is not the whole statement list: Postgres compiled every predicate written against
 * this column with its OLD type and cannot recompile one, so a partial index or a CHECK that reads
 * it is dropped FIRST and `moved` carries the names on to the arms that would otherwise act on
 * them. Without that the retype is `42883` and the migration aborts mid-run
 * (`retype-dependents.ts`).
 */
function retypeColumn(
  live: TableDescription,
  column: ColumnDescriptionLike,
  recorded: ColumnDescription,
  plan: Plan,
  moved: MovedAside,
  retyped: ReadonlySet<string>,
): Regeneration {
  const wanted = sqlType(column.kind);
  const table = live.name;
  // A generated column moves by its own rules — see `generated-column.ts`. Asked whenever EITHER
  // side is one, because becoming generated and ceasing to be are both changes with a statement.
  if (isGenerated(column) || recorded.generated !== undefined) {
    return regenerate(live, column, wanted, recorded, plan, moved);
  }
  // The set, never `recorded.dataType === wanted` a second time: `retypedColumns` decided this for
  // the whole schema before any statement was written, because the foreign keys a retype breaks
  // are recorded on tables this diff is not looking at (`retype-keys.ts`).
  if (!retyped.has(column.column)) return 'unchanged';
  moveDependentsAside(live, column.column, plan, moved);
  retypeOverDefault(table, column, recorded, plan);
  moved.defaults.add(column.column);
  return 'altered';
}

function diffTable(
  entity: EntityDescriptionLike,
  live: TableDescription,
  plan: Plan,
  retyped: ReadonlySet<string>,
  contracts: NotNullContracts,
): void {
  const { concurrent } = contracts;
  const existing = new Map(live.columns.map((column) => [column.name, column]));
  const added = new Set<string>();
  // A column `regenerate` had to replace outright: `add column` implies no index, so every index
  // over it has to be stated again even though its own definition never moved.
  const rebuilt = new Set<string>();
  // What a retype dropped ahead of itself, read by the two arms below.
  const moved: MovedAside = { indexes: new Set(), checks: new Set(), defaults: new Set() };
  for (const column of entity.columns) {
    const recorded = existing.get(column.column);
    if (recorded !== undefined) {
      if (retypeColumn(live, column, recorded, plan, moved, retyped) === 'rebuilt') {
        rebuilt.add(column.column);
      } else {
        // After any retype, so nullability moves on the column's new type. A rebuilt column was
        // re-added carrying its whole clause, so it has nothing left to move. A retype already
        // moved the default, across the type (`column-alter.ts`).
        alterColumnInPlace(
          entity,
          column,
          moved.defaults.has(column.column)
            ? {
                ...recorded,
                default: wantedDefault(column, recorded),
                // The retype's ALTER stated the collation too (`retypeColumn`).
                collation: column.collation,
              }
            : recorded,
          plan,
          contracts,
        );
      }
      continue;
    }
    added.add(column.column);
    // A NOT NULL add with no default cannot succeed on a populated table: it is EXPANDED here —
    // added nullable, which is what this file's snapshot records (`beforeContract`) — and
    // CONTRACTED in the non-transactional step (`not-null-contract.ts`). A NULL row stops that step
    // alone; backfilled, the next `x db migrate` finishes it. A key column owes no contract: `add
    // primary key` makes it NOT NULL.
    //
    // A GENERATED column is the exception and not a special case of it: the database computes it
    // for every existing row inside the same `add column`, so it lands NOT NULL and populated in
    // one statement — measured. Emitting it nullable would leave a contract step whose backfill
    // nobody can perform, since a generated column cannot be written to.
    const nullable = column.notNull && !isGenerated(column) && defaultExpression(column) === null;
    // That follow-up is an UPDATE, and an append-only table's trigger refuses every one.
    if (nullable && entity.appendOnly === true)
      throw appendOnlyBackfillRefused(entity, column, 'added');
    const clause = nullable ? columnClause({ ...column, notNull: false }) : columnClause(column);
    plan.up.push(`alter table ${identifier(entity.table).text} add column ${clause};`);
    if (nullable && !entity.primaryKey.includes(column.column)) {
      contractNotNull(entity.table, column.column, contracts);
    }
    plan.down.push(
      `alter table ${identifier(entity.table).text} drop column ${identifier(column.column).text};`,
    );
  }

  // Both directions, in `index-plan.ts`: a recorded index the entity no longer declares is DROPPED
  // there, which is the arm this loop did not have for as long as it lived here.
  indexPlan(entity, live, plan, { added, rebuilt, moved: moved.indexes, concurrent });

  // Last: a CHECK may read a column this migration just added, and `add constraint` on a column
  // that does not exist yet is `42703`. `check-ddl.ts` owns which of them move; `rebuilt` because a
  // column dropped and re-added lost its constraint while the snapshot still records it, and
  // `moved.checks` because a retype already dropped the ones written against the old type.
  checkPlan(entity, live, plan, rebuilt, moved.checks, concurrent);
}

export { snapshotOf } from './generate-snapshot';

export interface GenerateOptions {
  /** `partition` rides on the description when `entity({ partitionBy })` declares one. */
  readonly entities: readonly EntityDescriptionLike[];
  /** The schema migrations already declare — `expectedSchema(migrations, ledger)`. */
  readonly current?: SchemaDescription | undefined;
  readonly name: string;
  readonly now?: Date | undefined;
  /** Allow a DROP COLUMN whose down cannot restore the data. `x db gen --allow-destructive`. */
  readonly allowDestructive?: boolean | undefined;
  /**
   * Drop a column that was never retired, for an app that stops before it starts: one instance, or
   * `strategy: Recreate`. `x db gen --rolling-unsafe`. Consent to the outage and not to the loss,
   * so `allowDestructive` is still asked of it.
   */
  readonly rollingUnsafe?: boolean | undefined;
  /**
   * Tables a live query subscribes to, so logical replication carries the old row —
   * `@ultimat3/realtime` refuses a subscription without it. Absent or empty emits nothing.
   *
   * A parameter and never an `EntityDescriptionLike` field: which tables need it is DECLARED by
   * each `live: true` query's `subscribes:`, never derived — the relation is a literal inside the
   * query's `sql:` callback, which nothing can invoke without valid input. This package is tier 1
   * and can see neither the manifest nor `@ultimat3/query`, so `@ultimat3/cli`'s `db-generate.ts`
   * is the one caller that can answer it.
   */
  readonly replicaIdentityFull?: readonly string[] | undefined;
  /**
   * `database.rowSecurity` and each tenant table's column (`describeTenancy()`): a parameter for
   * `replicaIdentityFull`'s reason — a config fact no entity carries. Absent is off, so a recorded
   * policy is dropped: `@ultimat3/cli`'s `db-generate.ts` passes it on every run.
   */
  readonly rowSecurity?: RowSecurityOption | undefined;
}

export interface GeneratedMigration {
  readonly id: string;
  readonly name: string;
  readonly fileName: string;
  readonly up: string;
  readonly down: string;
  readonly snapshot: SchemaDescription;
  /**
   * Whether `up` destroys data. Read off the generated SQL by the same classifier the gate runs,
   * never assembled a second time from what the diff happened to push — one answer, so a migration
   * cannot be written unmarked and then refused by `x verify` for lacking the mark.
   */
  readonly destructive: boolean;
  /**
   * `true` when `--rolling-unsafe` let this `up` drop a column it never retired. Absent otherwise.
   * `x db gen` writes it as `-- rolling-unsafe: true`, the line the `drift` step's rail reads.
   */
  readonly rollingUnsafe?: boolean | undefined;
  /**
   * Every declaration this generator could not write down. Empty on a migration that carries the
   * whole schema, which is what makes it readable as a verdict rather than as noise — and the same
   * list `unrenderedComment` writes into the top of `up`, so a caller that would rather refuse
   * (`x db gen`) and a reviewer reading the committed file are looking at one answer.
   */
  readonly unrendered: readonly UnrenderedDeclaration[];
  /**
   * `false` when `up` opens with `-- transaction: false` and the runner applies it statement by
   * statement outside a transaction — the step holding every concurrent index build and every
   * index removal (`concurrent-plan.ts`).
   */
  readonly transactional: boolean;
  /**
   * The columns this diff makes required on a table that already exists: a row holding NULL in one
   * stops the contract step, and every migration after it, until it is filled. Absent when there is
   * none. For `x db gen` to say while the entity is still open, not for `x db migrate` to discover.
   */
  readonly required?: readonly ContractedColumn[] | undefined;
  /**
   * The non-transactional step this diff ALSO needs, when it needs both: `<id>_concurrently`,
   * sorting right after this one, written as a file of its own. Absent when the diff holds only
   * one kind — a diff that only builds or drops indexes IS the non-transactional step.
   */
  readonly followUp?: GeneratedMigration | undefined;
}

export function migrationStamp(now: Date): string {
  return now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

export function slugify(name: string): string {
  // Split and join, never a trim regex: linear whatever the name holds.
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '')
    .join('_');
}

export function generateMigration(given: GenerateOptions): GeneratedMigration {
  // One list for every arm below: a target's same-tenant index is declared by whoever points at it,
  // and neither `createTable`, `diffTable` nor a snapshot may hold a different answer.
  // Views leave here, before any table arm: none of them is a table (`generate-view.ts`).
  const { tables, views } = splitViews(given.entities);
  // A renamed column is asked about and moved first: every arm below then reads one recorded schema,
  // with the new name on it, and writes only what changed besides the name.
  const freed = freeMovedNames(tables, given.current ?? { tables: [] }, views);
  const renames = renameColumns(tables, freed.current, given);
  const { current, fates } = renames;
  const options = { ...given, fates, entities: withSameTenantIndexes(tables, current) };
  const plan: Plan = { up: [], down: [] };
  // Applied AFTER `plan`, outside its transaction, in a step of its own (`concurrent-plan.ts`).
  const concurrent = emptyConcurrentPlan(keysUnderIndexes(options.entities, current, views));
  // Every column that step makes NOT NULL: the files ahead of it record each one nullable.
  const contracts: NotNullContracts = { concurrent, columns: [] };
  // Merged into `plan` once every table statement is in, never interleaved with them.
  const constraints: Plan = { up: [], down: [] };
  // Merged in BEFORE them, for the mirror-image reason: a key still pointing at a table this
  // migration drops makes that `drop table` `2BP01`.
  const preDrops: Plan = { up: [], down: [] };
  // Ahead of EVERYTHING, and at the far end of `down`: a foreign key compiled against a column
  // being retyped has to be gone before the first ALTER and back after the last one, and both ends
  // of one key can move in two different entities' diffs (`retype-keys.ts`).
  const preAlters: Plan = { up: [], down: [] };
  // Around the renames: a policy goes before the column it names, and `down` puts it, and a trigger
  // it takes back, over the old name. With nothing renamed, a trigger's place in `down` is as before.
  const aroundRenames: Plan = { up: [], down: [] };
  const renaming = renames.up.length > 0;
  const wanted = new Set(options.entities.map((entity) => entity.table));
  // The tables this run brings into being, read by the replica-identity arm below: their `down` is
  // already `drop table`, so reverting the identity ahead of it performs nothing.
  const created = new Set<string>();

  const doomed = new Set(
    current.tables.filter((table) => !wanted.has(table.name)).map((table) => table.name),
  );
  // Before the loop, because the answer spans it: `diffTable` is handed one entity's recorded row
  // and the key that a retype of its column breaks is recorded on whichever table OWNS the key.
  const retyped = retypedColumns(options.entities, current);
  const predropped = moveKeysAside(current, retyped, doomed, preAlters);
  const plans: ConstraintPlans = { constraints, preDrops, doomed, predropped, concurrent };
  let droppedUnretired = renaming;

  for (const entity of options.entities) {
    const live = findTable(current, entity.table);
    if (live === undefined) {
      plan.up.push(...createTable(entity));
      plan.down.push(`drop table ${identifier(entity.table).text};`);
      created.add(entity.table);
      continue;
    }
    // The key first and last, around every column statement of the table (`primary-key.ts`): the
    // snapshot below records `entity.primaryKey`, and until this arm existed nothing produced it.
    // Before any statement: a plain column becoming generated is a drop, and is asked as one.
    if (admitRebuilds(entity, live, options)) droppedUnretired = true;
    retirePlan(entity, live, plan, options.entities);
    dropChangedKey(entity, live, current, plan, options.name);
    diffTable(entity, live, plan, retypedIn(retyped, entity.table), contracts);
    if (dropColumns(entity, live, plan, plans, options)) droppedUnretired = true;
    addChangedKey(entity, live, plan, options.name);
  }

  // After every table's diff, so the deferred step already says which target indexes it builds.
  for (const entity of options.entities) {
    foreignKeyPlan(entity, findTable(current, entity.table), plans);
  }

  const order = dropOrder(current.tables.filter((table) => !wanted.has(table.name)));
  const arrived = options.entities.filter((entity) => created.has(entity.table));
  for (const table of order.tables) {
    if (options.allowDestructive !== true || asksToRename(table, options.name)) {
      throw tableDropRefusal(table, arrived, options.name, options.rollingUnsafe);
    }
  }
  plan.up.push(...preDrops.up, ...order.constraints);
  plan.down.push(...preDrops.down, ...order.constraints.map(() => '-- constraint not restored'));
  for (const table of order.tables) {
    plan.up.push(`drop table ${identifier(table.name).text};`);
    // `identifier` in a comment too: a `--` ends at the first newline, so a name holding one
    // would put a second command on the next line of `down`.
    plan.down.push(
      `-- ${identifier(table.name).text} cannot be restored; recover it from a backup`,
    );
  }

  plan.up.push(...constraints.up);
  plan.down.push(...constraints.down);

  // After every table exists, so a `create table` in this same migration is already above it.
  appendOnlyPlan(plan, options.entities, current, created);
  // History, its guard and counters, the same way: after every table they name exists.
  triggerPlan(renaming ? { ...plan, down: aroundRenames.down } : plan, options.entities, current);
  // Each tenant table's policy, both directions (`row-security-plan.ts`), on tables that exist.
  const rowSecurity = rowSecurityInput(options.entities, current, options.rowSecurity);
  rowSecurityPlan(plan, rowSecurity);
  movePolicies(renaming ? aroundRenames : preAlters, plan, rowSecurity);
  // The partitions a new partitioned table starts with: after its indexes so each clones them, and
  // after its policy, because the function closes a guarded table's partitions as it makes them.
  partitionPlan(plan, options.entities, current, newlyGuarded(rowSecurity));
  renewPolicies(concurrent, rowSecurity);

  // Dead last in `up`, and it is the only placement that is right for every arm: the table has to
  // exist, and a `create table` in this same migration is the reason it might not. It is ordered
  // against nothing else — replica identity constrains no column, no index and no constraint — so
  // the end is where it can never be read as depending on a statement above it.
  const replicaIdentity: ReplicaIdentityInput = {
    wanted: options.replicaIdentityFull,
    declared: wanted,
    created,
    current,
  };
  replicaIdentityPlan(plan, replicaIdentity);

  const id = `${migrationStamp(options.now ?? systemClock.now())}_${slugify(options.name)}`;
  // At the TOP of `up`, so what is MISSING is the first thing read — and a line comment, so it is
  // noise to every reader that matters: `statementsOf` drops a chunk of comments alone,
  // `stripSqlNoise` blanks it before `isDestructiveMigration` looks for a verb, and the server ignores it.
  //
  // Never onto an EMPTY diff. `@ultimat3/cli`'s `generateAppMigration` reads `up.trim().length` as
  // "nothing changed" and re-records the hash sidecar instead of writing a file; a comment there
  // would make every `x db gen` on an app with an unrendered default write a migration holding no
  // statement — a ledger row, a checksum and a place in the apply order for nothing. The list is
  // still on `GeneratedMigration.unrendered`, which is where a caller with no file reads it.
  //
  // `current`, not the entities alone: an `assert` whose CHECK a previous migration recorded is a
  // loss only because THIS plan drops it, and the recorded schema is the only thing that knows.
  const unrendered = [...unrenderedOf(options.entities, current), ...ownPolicies(rowSecurity)];
  // Dropped ahead of every table statement and created after the last one: a view compiled against
  // a column this migration retypes or drops is `0A000`/`2BP01` otherwise.
  const viewed = viewPlan(views, current, [...renames.up, ...preAlters.up, ...plan.up]);
  const steps = assembleSteps({
    id,
    name: options.name,
    // An index's extension ahead of it (`index-extension.ts`): `gin_trgm_ops` does not exist before.
    up: [
      ...schemaLockdown(rowSecurity),
      ...extensionStatements(options.entities, current),
      ...viewed.before.up,
      ...freed.up,
      ...aroundRenames.up,
      ...renames.up,
      ...preAlters.up,
      ...plan.up,
      ...viewed.after.up,
    ],
    // Reverse order: the last thing created is the first thing dropped. `preAlters` goes in at the
    // FRONT here precisely so reversal puts it last — a key is added back only once both of its
    // ends have been retyped back, which is every other statement in the script.
    down: [
      ...viewed.before.down,
      ...freed.down,
      ...aroundRenames.down,
      ...renames.down,
      ...preAlters.down,
      ...plan.down,
      ...viewed.after.down,
    ].reverse(),
    concurrent,
    snapshot: recordTriggers(
      recordRetired(
        snapshotOf(
          [...options.entities, ...views],
          replicaIdentityFullAfter(replicaIdentity),
          rowSecurityAfter(rowSecurity),
        ),
        options.entities,
        current,
      ),
      options.entities,
    ),
    unrendered,
    ...(droppedUnretired ? { rollingUnsafe: true } : {}),
  });
  // A contract always lands in the non-transactional step, so with a transactional file ahead of
  // it that file's snapshot is what the database holds until the step runs: the columns nullable.
  const required = contracts.columns.length === 0 ? {} : { required: contracts.columns };
  if (steps.followUp === undefined) return { ...steps, ...required };
  return { ...steps, ...required, snapshot: beforeContract(steps.snapshot, contracts.columns) };
}
