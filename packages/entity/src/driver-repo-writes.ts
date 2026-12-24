// Single responsibility: the write half of a `defineDriver` repository. A custom store enforces
// no CHECK constraint, so EVERY invariant is judged here on the row as it will be stored, with the
// tenant, before the store is called — and the store is handed only scoped plans and judged rows.

import { refuseAbandoned } from '@ultimat3/db';
import { keyOf } from './batch-read';
import { conflictKeys, upsertPlan } from './bulk-write';
import { entityNow } from './clock';
import { narrowRow } from './columns';
import { copyColumns } from './copy-plan';
import { kindOf, valueAt } from './cursor';
import { byKeys, checkedDelete } from './driver-delete';
import { type MovedRow, restoreMoved, tornBatch } from './driver-kit-checked-rollback';
import { checkedUpdate } from './driver-kit-checked-update';
import type { DriverScope } from './driver-scope';
import { versionedWrites } from './driver-versioned-write';
import {
  assertWrittenInScope,
  type Beside,
  besideUpserted,
  sameTenantProperties,
  sameTenantReferences,
} from './driver-write-scope';
import { type EntityCore, SOFT_DELETE_COLUMN } from './entity';
import { notFound } from './errors';
import {
  assertedRowsTooMany,
  assertInvariants,
  type Invariant,
  MAX_ASSERTED_ROWS,
  returnedBound,
} from './invariants';
import { judgedRules } from './judged-write';
import { mergedRow } from './memory-update';
import { incrementedColumns, type RowUpdate } from './patch-increment';
import { idPlan, namedColumns, singleKeyOf } from './plan';
import type { FilteredWriteOptions, Repo, RepoOptions, Tx } from './repo';
import { rowKey } from './row-key';
import { advancingVersionColumn, deletionStamp, VERSION_STEP_MS } from './search-index-version';
import { writtenRowsSink } from './search-written-rows';
import { assertRowTenant, type QueryPlan } from './tenancy';
import type { RowPatch, RowWrite } from './types';
import { judgeUpdateMany, updateManyPlan } from './update-many';
import { assertVersionedUpdate, versionOf } from './version-lock';
import { updateWherePlan, writeWherePlan } from './write-where';

export type DriverWrites<Row> = Pick<
  Repo<Row>,
  | 'insert'
  | 'insertAll'
  | 'upsertAll'
  | 'update'
  | 'delete'
  | 'deleteWhere'
  | 'updateWhere'
  | 'updateWhereReturning'
  | 'insertAllCount'
  | 'upsertAllCount'
  | 'copyAll'
  | 'updateMany'
>;

export const driverWrites = <Row>(scope: DriverScope<Row>): DriverWrites<Row> => {
  const { entity, raw } = scope;
  const judgeReferences = sameTenantReferences(entity, scope.rawFor, scope.definition.name);
  /** What the store handed back, checked against the tenants the write named. */
  const returned = (op: string, written: readonly Row[], rows: readonly Row[]) =>
    assertWrittenInScope(scope.definition.name, entity, op, written, rows);

  /** Narrowed, tenant-checked and judged as one batch, before any of it is stored. */
  const judged = (op: string, given: readonly RowWrite<Row>[]): readonly Row[] => {
    const batch = given.map((row) => narrowRow<Row>(entity.$columns, row));
    for (const row of batch) {
      assertRowTenant(entity.$name, entity.$tenantColumn, op, row);
      entity.$assert(row);
    }
    return batch;
  };

  /**
   * The rows a write left, read back by their keys alone — a patch may move a row out of the
   * filter that matched it — for the search mirror, which asked (`writtenRowsSink`).
   */
  const writtenBack = async (
    op: string,
    plan: QueryPlan,
    rows: readonly Row[],
    tx: Tx | undefined,
  ) => {
    const keyed = byKeys(scope, { ...plan, where: [] }, rows);
    const read: Row[] = [];
    for (const each of keyed) {
      const found = await raw.select({ plan: each, after: undefined, limit: rows.length, tx });
      read.push(...scope.checked(op, each, found));
    }
    return read;
  };

  /** What a patch writes: its narrowed values, and the searchable version the store advances. */
  const shapeOf = (patch: object) => {
    const version = advancingVersionColumn(entity as EntityCore<unknown>);
    const advance =
      version !== undefined && namedColumns(patch).some(([key]) => key === version)
        ? { property: version, stepMs: VERSION_STEP_MS }
        : undefined;
    const narrowed = narrowRow<Record<string, unknown>>(
      entity.$columns,
      Object.fromEntries(namedColumns(patch)),
    );
    return { advance, narrowed };
  };

  /**
   * A patch applied to the rows a plan matches. With an invariant declared, every merged row is
   * judged first, bounded as a judged write is on Postgres; then one store call. Answers how many
   * rows the store wrote. A searchable entity's version is the STORE's to advance, per row and
   * atomically (`DriverRepo.update`'s `advance`): a value the kit computed from a read would let a
   * second process's newer version be written over. `found` is the rows a won compare-and-set
   * compared against — the row as it stood when written, which `updateMany`'s rollback restores;
   * `cas` takes that path even with nothing to judge, so a CAS store always reports them. `rules`
   * are the invariants judged: a filtered write's are the ones its patch can move (`judged-write.ts`).
   * `beside` is what the same call writes, when this is one of several store calls.
   */
  const patchedRows = async (
    op: string,
    plan: QueryPlan,
    patch: object,
    options: RepoOptions | undefined,
    cas = false,
    rules: readonly Invariant<Row>[] = entity.$invariants,
    beside?: Beside<Row>,
  ): Promise<{
    readonly written: number;
    readonly found: readonly Row[] | undefined;
    /** What each won per-row write stored, in `found`'s order; only the per-row path knows. */
    readonly results?: readonly Row[];
  }> => {
    const tx = scope.txOf(op, options);
    const references = (rows: readonly Row[]) => judgeReferences(rows, tx, beside);
    // Nothing to judge: no read-back and no cap — one store call, as Postgres sends one statement.
    // The patch's tenant was judged by the caller; a soft-delete stamp names none.
    const movesReference = namedColumns(patch).some(([key]) =>
      sameTenantProperties(entity).has(key),
    );
    const sink = writtenRowsSink();
    const { advance, narrowed } = shapeOf(patch);
    // A declared version lock is per row (`v = stored + 1`), and so is `increment(n)` (`c = stored
    // + n`), which one store patch cannot say: the judged path below, one write per row conditioned
    // on the compared columns as read (`driver-versioned-write.ts`). The version alone suffices
    // where declared: every write moves it.
    const version = versionOf(entity);
    const lock = version === null ? incrementedColumns(patch) : [version];
    const nothingToJudge = rules.length === 0 && !movesReference;
    if (nothingToJudge && lock.length === 0 && !(cas && raw.updateChecked !== undefined)) {
      // The search mirror asked for the rows: read them first, as the judged path does. Past the
      // judged bound they are not handed over — the mirror logs the write it could not name.
      const before =
        sink === undefined
          ? []
          : scope.checked(
              op,
              plan,
              await raw.select({ plan, after: undefined, limit: MAX_ASSERTED_ROWS + 1, tx }),
            );
      const written = await raw.update({ plan, tx }, narrowed, advance);
      if (sink !== undefined && before.length <= MAX_ASSERTED_ROWS) {
        sink(await writtenBack(op, plan, before, tx));
      }
      return { written, found: undefined };
    }
    // Unversioned: the judge and the write are one compare-and-set when the store offers it.
    if (lock.length === 0) {
      const checked = await checkedUpdate(scope, {
        op,
        plan,
        patch,
        advance,
        narrowed,
        tx,
        references,
        rules,
      });
      if (sink !== undefined && checked.found.length > 0) {
        sink(await writtenBack(op, plan, checked.found, tx));
      }
      return { written: checked.written, found: checked.found };
    }
    // Every rule in `rules`, a SQL-expressible one always: a custom store enforces no CHECK.
    const found = scope.checked(
      op,
      plan,
      await raw.select({ plan, after: undefined, limit: MAX_ASSERTED_ROWS + 1, tx }),
    );
    if (found.length > MAX_ASSERTED_ROWS) throw assertedRowsTooMany(entity.$name, op, found.length);
    const [first] = found;
    if (first === undefined) return { written: 0, found };
    const results = found.map((row) => mergedRow(entity, row, patch));
    for (const merged of results) {
      assertRowTenant(entity.$name, entity.$tenantColumn, op, merged);
      assertInvariants(entity.$name, rules, merged);
    }
    await references(results);
    // The row each won write was conditioned on: what `updateMany`'s rollback restores.
    const won: Row[] = [];
    const stored: Row[] = [];
    const written = await versionedWrites(scope, {
      op,
      plan,
      patch,
      lock,
      found,
      results,
      advance,
      narrowed,
      tx,
      references,
      wrote: (row, result) => {
        won.push(row);
        stored.push(result);
      },
    }).catch(async (error: unknown) => {
      // One store call per row, so a refusal part way leaves the rows before it written: written
      // back, as Postgres's one statement leaves none, so a re-run counts each row once.
      const moved = won.map((row, at) => ({ stored: row, result: stored[at] as Row, patch }));
      throw await rolledBack(op, moved, options, tx, error);
    });
    if (sink !== undefined) sink(await writtenBack(op, plan, found, tx));
    return { written, found: won, results: stored };
  };
  /**
   * The error a per-row write refused part way rethrows, once the rows it wrote are written back:
   * itself, or torn when another writer moved one first. Addressed by the full primary key.
   */
  const rolledBack = async (
    op: string,
    moved: readonly MovedRow<Row>[],
    options: RepoOptions | undefined,
    tx: Tx | undefined,
    error: unknown,
  ): Promise<unknown> => {
    if (moved.length === 0) return error;
    const keys = entity.$primaryKey;
    const kept = await restoreMoved(scope, moved, { op, keys, options, tx });
    return kept.length > 0 ? tornBatch(op, entity.$table, kept, error) : error;
  };

  /** A filtered write: judged by the rules its patch can move. */
  const patched = async (
    op: string,
    plan: QueryPlan,
    patch: object,
    options: RepoOptions | undefined,
  ): Promise<number> =>
    (await patchedRows(op, plan, patch, options, false, judgedRules(entity, patch))).written;

  /** Hard or soft, decided once so `delete(id)` and `deleteWhere` cannot drift apart. */
  const removed = (op: string, plan: QueryPlan, options: RepoOptions | undefined) =>
    entity.$softDelete
      ? patched(
          op,
          plan,
          deletionStamp(entity as EntityCore<unknown>, SOFT_DELETE_COLUMN, entityNow()),
          options,
        )
      : checkedDelete(scope, op, plan, options);

  const updated = async (
    op: 'updateWhere',
    filter: RowPatch<Row>,
    given: RowUpdate<Row>,
    options: FilteredWriteOptions | undefined,
  ): Promise<number> => {
    refuseAbandoned();
    const patch = entity.$parsePatch(given) as RowPatch<Row>;
    const plan = scope.storePlan(op, updateWherePlan(entity, filter, patch, options, op));
    assertRowTenant(entity.$name, entity.$tenantColumn, op, patch);
    return patched(op, plan, patch, options);
  };

  /**
   * `updateWhereReturning`, offered only over a store with `updateChecked` and an unversioned
   * entity: the won compare-and-set names exactly the rows written — the ones judged — so they can
   * be answered, read back under the keys the patch left them. A count-only store cannot tell its
   * rows from a concurrent writer's, so the typed handle refuses the call there (#1369).
   */
  const returning = async (
    filter: RowPatch<Row>,
    given: RowUpdate<Row>,
    options: FilteredWriteOptions | undefined,
  ): Promise<readonly Row[]> => {
    refuseAbandoned();
    const op = 'updateWhereReturning';
    const patch = entity.$parsePatch(given) as RowPatch<Row>;
    const plan = scope.storePlan(op, updateWherePlan(entity, filter, patch, options, op));
    assertRowTenant(entity.$name, entity.$tenantColumn, op, patch);
    const tx = scope.txOf(op, options);
    const references = (rows: readonly Row[]) => judgeReferences(rows, tx);
    const bound = (matched: number) => returnedBound(entity.$name, matched);
    const rules = judgedRules(entity, patch);
    // `increment(n)` is per row: the per-row path, whose results are what each won write stored.
    if (incrementedColumns(patch).length > 0) {
      bound(await raw.count({ plan, tx }));
      const { results = [] } = await patchedRows(op, plan, patch, options, false, rules);
      // The search mirror was already handed these rows by the per-row path.
      return shapeOf(patch).advance === undefined ? results : writtenBack(op, plan, results, tx);
    }
    const write = { op, plan, patch, ...shapeOf(patch), tx, references, bound, rules };
    const { written, found } = await checkedUpdate(scope, write);
    if (written === 0) return [];
    // What the won set wrote, as `returning *` answers it: a read-back would carry a later
    // writer's values, or drop a counted row. Only an advanced version is the store's to tell.
    const merged = found.map((row) => mergedRow(entity, row, patch));
    const rows = write.advance === undefined ? merged : await writtenBack(op, plan, merged, tx);
    writtenRowsSink()?.(rows);
    return rows;
  };
  const answers = raw.updateChecked !== undefined && versionOf(entity) === null;

  const writes: DriverWrites<Row> = {
    ...(answers ? { updateWhereReturning: returning } : {}),
    async insert(values, options) {
      refuseAbandoned();
      const [row] = judged('insert', [values]);
      if (row === undefined) return narrowRow<Row>(entity.$columns, values);
      const tx = scope.txOf('insert', options);
      await judgeReferences([row], tx);
      const stored = await raw.insert([row], { tx });
      const [written] = returned('insert', [row], stored);
      return written ?? row;
    },

    async insertAll(given, options) {
      refuseAbandoned();
      const batch = judged('insertAll', given);
      if (batch.length === 0) return [];
      const tx = scope.txOf('insertAll', options);
      await judgeReferences(batch, tx);
      return returned('insertAll', batch, await raw.insert(batch, { tx }));
    },

    async upsertAll(given, args) {
      refuseAbandoned();
      scope.need('upsertAll', 'upsert');
      const batch = given.map((row) => narrowRow<Row>(entity.$columns, row));
      const { onConflict, onMatch = 'update', overwrites } = args;
      const plan = upsertPlan(entity, batch, onConflict, onMatch, overwrites);
      conflictKeys(entity, plan, batch);
      judged('upsertAll', batch);
      const tx = scope.txOf('upsertAll', args);
      await judgeReferences(batch, tx, besideUpserted(entity, plan, batch));
      const stored = (await raw.upsert?.(batch, plan, { tx })) ?? [];
      return returned('upsertAll', batch, stored);
    },

    async update(id, given, options) {
      refuseAbandoned();
      const op = 'update';
      const patch = entity.$parsePatch(given);
      assertVersionedUpdate(entity, patch);
      const plan = scope.storePlan(op, idPlan(entity, id, options, op));
      assertRowTenant(entity.$name, entity.$tenantColumn, op, patch);
      // Every rule, as `update(id)` judges on Postgres and in memory: only a filtered write narrows.
      const wrote = namedColumns(patch).length > 0 && (await patchedRows(op, plan, patch, options));
      if (wrote !== false && wrote.written === 0) {
        throw notFound(entity.$name, id);
      }
      // The row as the store now holds it — what `returning *` answers on Postgres: read by the
      // key the patch left it under, soft-deleted or not, since the patch may have moved either.
      const tx = scope.txOf(op, options);
      // Only a patch that NAMES the stamp may read a soft-deleted row back: an empty patch wrote
      // nothing, so `update(deletedId, {})` stays the `X_NOT_FOUND` both shipped drivers answer.
      const named = namedColumns(patch);
      const movedTo = named.find(([column]) => column === singleKeyOf(entity, op));
      const key = movedTo === undefined ? id : String(movedTo[1]);
      const stamps = entity.$softDelete && named.some(([column]) => column === SOFT_DELETE_COLUMN);
      const reread = scope.storePlan(op, idPlan(entity, key, options, op), stamps);
      const [after] = scope.checked(
        op,
        reread,
        await raw.select({ plan: reread, after: undefined, limit: 1, tx }),
      );
      if (after === undefined) throw notFound(entity.$name, id);
      return after;
    },

    async delete(id, options) {
      refuseAbandoned();
      const plan = scope.storePlan('delete', idPlan(entity, id, options, 'delete'));
      if ((await removed('delete', plan, options)) === 0) throw notFound(entity.$name, id);
    },

    async deleteWhere(filter, options) {
      refuseAbandoned();
      const op = 'deleteWhere';
      return removed(op, scope.storePlan(op, writeWherePlan(entity, filter, options, op)), options);
    },

    updateWhere: async (filter, given, options) => updated('updateWhere', filter, given, options),

    // A store answers rows from every insert, so the count is their length: one judging path.
    insertAllCount: async (given, options) => (await writes.insertAll(given, options)).length,
    upsertAllCount: async (given, args) => (await writes.upsertAll(given, args)).length,
    copyAll: async (given, options) => {
      copyColumns(entity, given as readonly RowPatch<Row>[]);
      return (await writes.insertAll(given, options)).length;
    },

    /**
     * Judged as ONE batch first — tenant, invariants, keys, same-tenant references, the shape
     * `memoryRepo` judges — then one `patched` write per row, since a store's `update` sets one
     * patch on every row it matches. That is n store calls, so a refusal part way (a unique the
     * store judges against a row outside the batch) writes the rows already moved BACK before it
     * rethrows: all or nothing, as `updateWhere`'s single call is. Missing, soft-deleted and other
     * tenants' ids are not counted.
     */
    async updateMany(given, options) {
      refuseAbandoned();
      const op = 'updateMany';
      const plan = updateManyPlan(entity, given, options);
      if (plan.patches.length === 0) return 0;
      const tx = scope.txOf(op, options);
      const match = scope.storePlan(op, plan.match);
      const found = scope.checked(
        op,
        match,
        await raw.select({ plan: match, after: undefined, limit: plan.patches.length, tx }),
      );
      const merged = judgeUpdateMany(entity, plan, found, [], (row) => rowKey(entity, row));
      await judgeReferences(merged, tx);
      const kind = kindOf(entity, plan.key) ?? '';
      const cell = (row: unknown) => keyOf(kind, valueAt(row, plan.key));
      const before = new Map(found.map((row) => [cell(row), row]));
      const after = new Map(merged.map((row, at) => [cell(found[at]), row]));
      const moved: MovedRow<Row>[] = [];
      let written = 0;
      try {
        for (const { id, patch } of plan.patches) {
          const stored = before.get(keyOf(kind, id));
          const result = after.get(keyOf(kind, id));
          if (stored === undefined || result === undefined) continue;
          const one = scope.storePlan(op, idPlan(entity, id, options, op));
          // A CAS store reports the row its won set compared against: THAT is what was overwritten,
          // so the rollback restores it — the batch's first read may predate a newer writer.
          const { written: count, found: won } = await patchedRows(
            op,
            one,
            patch,
            options,
            true,
            entity.$invariants,
            () => merged,
          );
          if (count > 0) moved.push({ stored: won?.[0] ?? stored, result, patch });
          written += count;
        }
      } catch (error) {
        const rollback = { op, keys: [plan.key], options, tx };
        const kept = await restoreMoved(scope, moved, rollback);
        if (kept.length > 0) throw tornBatch(op, entity.$table, kept, error);
        throw error;
      }
      return written;
    },
  };
  return writes;
};
