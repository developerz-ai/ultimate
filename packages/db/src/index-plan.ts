// Single responsibility: which indexes an existing table gains, has rebuilt, or LOSES. Split out of
// `generate.ts` along the seam `check-ddl.ts` and `index-ddl.ts` already drew — `generate.ts`
// assembles a plan, `index-ddl.ts` writes the statements, and this file decides which of them go
// in.
//
// `checkPlan` is its shape, deliberately: "what does the record hold that the declaration does not"
// is one question, and a fourth spelling of it is the split axiom 1 refuses.
//
// The removal arm is why this file exists. `diffTable` walked `declaredIndexes(entity)` and matched
// by name, with no reverse pass, so an index the entities stopped declaring stayed on the database
// forever while the sidecar beside it stopped recording it — `examples/dummy` carried
// `member_unique_per_org`, `members_tz_idx` and `post_slug_unique_per_org` through every
// regeneration, and `x verify`'s drift step was green over all three because drift judges the
// declared side. The same defect `foreignKeyPlan` closed on 2026-08-19, one arm over.
//
// A UNIQUE index that a foreign key on another table stands on is dropped with the keys moved onto
// what replaces it (`index-under-key.ts`). With nothing to replace it the declaration is broken, the
// key has nothing to point at, and the failure arrives with the server's own words (2BP01).

import {
  buildConcurrently,
  type ConcurrentPlan,
  redefineConcurrently,
  removeConcurrently,
} from './concurrent-plan';
import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import type { Plan } from './foreign-key-plan';
import {
  createIndex,
  dropIndex,
  impliedByColumnClause,
  indexShape,
  redefineIndex,
} from './index-ddl';
import type { TableDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { LOCK_HEAVY_MARKER } from './migration-lock-lint';
import { indexDependsOn } from './retype-dependents';

/**
 * An existing table's index is built `concurrently` unless the entity says `concurrently: false`:
 * a plain build holds SHARE on the table, stopping every write for the length of the scan, and
 * `X_MIGRATION_LOCK_HEAVY` refuses one the generator did not mark. A partitioned parent is the
 * exception Postgres makes (`0A000`, `X_MIGRATION_CONCURRENT_PARTITIONED`): built plainly, marked.
 */
const buildsConcurrently = (
  entity: EntityDescriptionLike,
  index: IndexDescriptionLike,
  { underKeys }: ConcurrentPlan,
): boolean => {
  if (entity.partition !== undefined) return false;
  if (index.concurrently !== false) return true;
  // The replacement of an index foreign keys stand on goes in the step that moves them, whatever it
  // says: built ahead of it, its `down` would drop it with the keys still on it, one this migration
  // gave up among them, since `down` adds that one while both indexes stand and it takes the older.
  return index.unique && underKeys.held(entity.table, index.columns);
};

/**
 * A plain build on a table that was already there is a lock the author chose (`concurrently:
 * false`, a partitioned parent, a column rebuilt under ACCESS EXCLUSIVE anyway). The marker goes on
 * the line directly above THAT build, the only statement it admits, so `x db gen` never writes what
 * `x verify` refuses and a hand-added lock beside it is still judged.
 */
function pushPlainBuild(plan: Plan, build: string): void {
  plan.up.push(LOCK_HEAVY_MARKER, build);
}

/**
 * What the rest of this migration has already done to the columns underneath the indexes — every
 * field is a set of names some other arm produced, and each answers "this index is already gone".
 */
export interface IndexPlanContext {
  /** Columns this migration ADDS, whose own `unique` clause brings an index Postgres names. */
  readonly added: ReadonlySet<string>;
  /** Columns `regenerate` dropped and re-added outright — every index over one went with it. */
  readonly rebuilt: ReadonlySet<string>;
  /** Indexes a retype already dropped ahead of its ALTER (`moveDependentsAside`). */
  readonly moved: ReadonlySet<string>;
  /**
   * The non-transactional step (`concurrent-plan.ts`): every `concurrently: true` build and every
   * removal lands here, outside the transaction `plan` is applied in.
   */
  readonly concurrent: ConcurrentPlan;
}

/**
 * Which indexes an existing table gains, has rebuilt, or loses.
 *
 * Declared first and removed last, the order `checkPlan` uses. Both orders are safe — two indexes
 * over the same columns may coexist for the length of one migration — so the tie goes to the file
 * this one is a copy of.
 *
 * `down` is pushed FORWARDS and read backwards, because assembly reverses it: the restore of a
 * removed index therefore lands after the drop of everything created beside it.
 */
export function indexPlan(
  entity: EntityDescriptionLike,
  live: TableDescription,
  plan: Plan,
  context: IndexPlanContext,
): void {
  const indexed = new Map(live.indexes.map((index) => [index.name, index]));
  const declared = new Set<string>();
  for (const index of declaredIndexes(entity)) {
    declared.add(index.name);
    const recorded = indexed.get(index.name);
    // A rebuilt column took its indexes down with it, and a retype dropped the ones whose
    // predicate it could not survive — either way this one is CREATED rather than compared:
    // `redefineIndex` sees a definition that never moved and would emit nothing at all.
    const gone =
      context.moved.has(index.name) || index.columns.some((each) => context.rebuilt.has(each));
    // `concurrently` only where the table is live and the index is the only thing moving: a
    // rebuilt or retyped column already holds ACCESS EXCLUSIVE inside the transaction, so a
    // concurrent rebuild after it buys nothing and leaves the table without the index between.
    const concurrently = buildsConcurrently(entity, index, context.concurrent) && !gone;
    if (recorded !== undefined && !gone) {
      if (concurrently) {
        redefineConcurrently(entity.table, index, recorded, context.concurrent);
      } else if (indexShape(index) !== indexShape(recorded)) {
        // `redefineIndex`'s drop + create, with the marker between them: above the create only.
        const moved: Plan = { up: [], down: [] };
        redefineIndex(entity.table, index, recorded, moved);
        const [drop, ...builds] = moved.up;
        if (drop !== undefined) plan.up.push(drop);
        for (const build of builds) pushPlainBuild(plan, build);
        plan.down.push(...moved.down);
      }
      continue;
    }
    // `added` only: an index over a column that was already there is implied by no clause this
    // migration emits, so it still needs a statement of its own.
    if (impliedByColumnClause(entity, index, context.added)) continue;
    if (concurrently) {
      buildConcurrently(entity.table, index, context.concurrent);
      continue;
    }
    pushPlainBuild(plan, createIndex(entity.table, index));
    // The plain drop, always: this migration CREATED it, with `create index`, so it is an index
    // and never a constraint's — the ambiguity is about the recorded side only.
    plan.down.push(dropIndex(index.name));
  }
  removeUndeclared(entity, live, context, declared);
}

/**
 * Every recorded index this entity no longer declares, dropped — and restored in `down` from what
 * the SNAPSHOT recorded, never from what the entity declares, since the entity is precisely what
 * stopped describing it. The rule the retype path already states.
 *
 * ALWAYS concurrently, in the non-transactional step (`removeConcurrently`), whether or not the
 * index was built that way: a plain `drop index` takes ACCESS EXCLUSIVE on the TABLE, so every
 * read and write of a hot table queued behind it. Expand → contract: the drop — and the
 * constraint unhook a UNIQUE shape needs — lands in the step's CONTRACT phase, after everything the
 * transactional step and the step's own builds added, so a renamed index exists twice for a moment
 * and never zero times. Nothing records how an index was built, so the drop cannot depend on it.
 *
 * Four names are skipped, and each one is a statement Postgres would refuse or repeat:
 *
 * | skipped                                  | because |
 * |------------------------------------------|---------|
 * | `primary`                                | `drop index` on a primary key's index is 2BP01; the key is `TableDescription.primaryKey`, a different question |
 * | already in `context.moved`               | a retype dropped it ahead of the ALTER — a second drop is 42704 |
 * | over a column in `context.rebuilt`       | it went with the `drop column` half of `regenerate` — 42704 |
 * | over a column this migration DROPS       | `alter table … drop column` takes it, so a drop beside it says nothing new. The rule `foreignKeyPlan` applies to a constraint on a dropped column |
 * | reads a dropped column (predicate, expression, INCLUDE) | the same drop takes it (`indexDependsOn`); deferred to a follow-up, its `down` rebuilt a predicate over a column not there (42703) |
 *
 * A doomed TABLE needs no arm: `generate.ts` only reaches a diff for a table an entity still
 * declares, so `drop table` and this function never meet.
 */
function removeUndeclared(
  entity: EntityDescriptionLike,
  live: TableDescription,
  context: IndexPlanContext,
  declared: ReadonlySet<string>,
): void {
  const columns = new Set(entity.columns.map((column) => column.column));
  // `dropColumns`' own reading of "leaving": recorded, neither declared nor retired.
  const retired = new Set(entity.retired ?? []);
  const leaving = live.columns
    .map((column) => column.name)
    .filter((column) => !columns.has(column) && !retired.has(column));
  for (const recorded of live.indexes) {
    if (recorded.primary || declared.has(recorded.name)) continue;
    if (context.moved.has(recorded.name)) continue;
    if (recorded.columns.some((column) => context.rebuilt.has(column))) continue;
    if (!recorded.columns.every((column) => columns.has(column))) continue;
    if (leaving.some((column) => indexDependsOn(recorded, column))) continue;
    removeConcurrently(live.name, recorded, context.concurrent);
  }
}
