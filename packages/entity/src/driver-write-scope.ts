// Single responsibility: the two write-side guards a custom store cannot be trusted with. The rows a
// store hands back from a write are checked against the tenants the write named — a Mongo-style
// upsert answering the STORED document of a global unique hands over another tenant's row — and a
// same-tenant reference is judged by memory's own judge, over targets the kit looked up itself.

import { keyOf } from './batch-read';
import type { UpsertPlan } from './bulk-write';
import { kindOf, valueAt } from './cursor';
import { describeReferences } from './describe';
import { driverRowOutOfScope } from './driver-errors';
import type { DriverRepo } from './driver-kit-types';
import { referenceTargets } from './driver-reference-targets';
import type { EntityCore } from './entity';
import {
  type MemoryTables,
  memoryTable,
  sameTenantJudge,
  writtenBeside,
} from './memory-same-tenant';
import { getEntity } from './registry';
import type { Tx } from './repo';
import { rowKey } from './row-key';
import { assertRowTenant } from './tenancy';

/** How the kit reaches another entity's raw store in the same driver. */
export type RawFor = <R>(entity: EntityCore<R>) => DriverRepo<R>;

const cell = (entity: EntityCore, property: string, value: unknown): string =>
  keyOf(kindOf(entity, property) ?? '', value);

/**
 * Every returned row names a tenant one of the WRITTEN rows named — or, where a written row named
 * none, passes the actor check `assertRowTenant` applies. Refused whole, never filtered.
 */
export const assertWrittenInScope = <Row>(
  driverName: string,
  entity: EntityCore<Row>,
  operation: string,
  written: readonly Row[],
  returned: readonly Row[],
): readonly Row[] => {
  const column = entity.$tenantColumn;
  if (column === null) return returned;
  const own = entity as EntityCore;
  const named = written.map((row) => valueAt(row, column));
  const allowed = new Set(
    named
      .filter((value) => value !== null && value !== undefined)
      .map((value) => cell(own, column, value)),
  );
  const anyUnnamed = named.some((value) => value === null || value === undefined);
  for (const row of returned) {
    const value = valueAt(row, column);
    if (value !== null && value !== undefined && allowed.has(cell(own, column, value))) continue;
    if (anyUnnamed) {
      assertRowTenant(entity.$name, column, operation, row);
      continue;
    }
    throw driverRowOutOfScope(driverName, entity.$name, operation, column);
  }
  return returned;
};

/** The properties holding a same-tenant reference — a patch naming one has to be judged. */
export const sameTenantProperties = <Row>(entity: EntityCore<Row>): ReadonlySet<string> =>
  entity.$tenantColumn === null
    ? new Set()
    : new Set(
        describeReferences(entity.$name, Object.entries(entity.$columns))
          .filter((edge) => edge.sameTenant !== null)
          .map((edge) => edge.property),
      );

/** The rows written beside one, which it may name: its own tenant's is a target already there. */
export type Beside<Row> = (row: Row) => readonly Row[];

/**
 * An upsert's `Beside`. The store alone knows which rows collide, and one it skips, or overwrites in
 * part, is no target. So a row of the same tenant counts only when both columns of the key are what
 * the collision is judged by or what it writes: the pair is there either way. Another tenant's
 * always does — it can only refuse.
 */
export const besideUpserted = <Row>(
  entity: EntityCore<Row>,
  plan: UpsertPlan,
  batch: readonly Row[],
): Beside<Row> => {
  const tenant = entity.$tenantColumn;
  const settled = new Set([...plan.on, ...plan.set]);
  const certain = describeReferences(entity.$name, Object.entries(entity.$columns))
    .filter((edge) => edge.sameTenant !== null && edge.targetEntity === entity.$name)
    .every((edge) => settled.has(edge.targetProperty) && settled.has(tenant ?? ''));
  if (certain || tenant === null) return () => batch;
  const whose = (row: Row) => cell(entity as EntityCore, tenant, valueAt(row, tenant));
  return (row) => batch.filter((other) => whose(other) !== whose(row));
};

/**
 * `sameTenantJudge` over the targets a store was asked for first (`driver-reference-targets.ts`,
 * which refuses one that is only somebody else's): the judge answers as it does for the memory driver
 * (`X_DB_FOREIGN_KEY_VIOLATION`). `driver` is the store's name.
 */
export const sameTenantReferences = <Row>(
  entity: EntityCore<Row>,
  rawFor: RawFor,
  driver: string,
) => {
  const judge = (tables: MemoryTables) => sameTenantJudge(entity, tables);
  return async (
    rows: readonly Row[],
    tx: Tx | undefined,
    beside: Beside<Row> = () => rows,
  ): Promise<void> => {
    const tenant = entity.$tenantColumn;
    if (tenant === null || rows.length === 0) return;
    const edges = describeReferences(entity.$name, Object.entries(entity.$columns)).filter(
      (edge) => edge.sameTenant !== null,
    );
    if (edges.length === 0) return;
    const tables: MemoryTables = new Map();
    // By entity: two keys may name one, and its rows are judged together.
    const stored = new Map<string, Map<string, unknown>>();
    for (const edge of edges) {
      const target = getEntity(edge.targetEntity)?.core;
      if (target === undefined || target.$tenantColumn === null) continue;
      const own = entity as EntityCore;
      const asking =
        edge.targetEntity === entity.$name
          ? rows.filter((row) => !writtenBeside(own, edge, row, beside(row)))
          : rows;
      const write = { driver, entity: own, rows: asking, tenant, tx };
      const found = await referenceTargets(
        rawFor(target),
        target,
        target.$tenantColumn,
        edge,
        write,
      );
      const held = stored.get(target.$name) ?? new Map<string, unknown>();
      for (const row of found) held.set(rowKey(target, row), row);
      stored.set(target.$name, held);
      tables.set(
        target.$name,
        memoryTable(target, held, (row) => rowKey(target, row)),
      );
    }
    const verdict = judge(tables);
    for (const row of rows) verdict(row, beside(row));
  };
};
