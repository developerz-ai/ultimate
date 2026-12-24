// Single responsibility: the stored rows a same-tenant key is judged by when a custom store holds
// them. The store is asked for each tenant's own target, then whether what is missing is somebody
// else's: that is refused here, and "nowhere", which is accepted, is only ever an empty page.

import { keyOf } from './batch-read';
import { kindOf, valueAt } from './cursor';
import { driverRowOutOfScope } from './driver-errors';
import type { DriverRepo } from './driver-kit-types';
import type { EntityCore } from './entity';
import { sameTenantViolation } from './memory-same-tenant';
import { MAX_PAGE_SIZE } from './plan';
import type { ReferenceDescription } from './registry';
import type { Tx } from './repo';
import { rowKey } from './row-key';
import type { Predicate } from './tenancy';

/** Most rows the tenants and values of one read can name between them: one short of a page. */
export const MAX_TARGETS_PER_READ = MAX_PAGE_SIZE - 1;

/** Cells, each under the spelling the target's column gives it. */
type Cells = Map<string, unknown>;

/** The write whose keys are judged. */
export interface ReferencingWrite {
  /** Named when the store breaks its contract. */
  readonly driver: string;
  readonly entity: EntityCore;
  /** The rows whose target is not among the ones written beside them. */
  readonly rows: readonly unknown[];
  readonly tenant: string;
  readonly tx: Tx | undefined;
}

/** What one read asks for: every value beside every tenant, and which tenant asks for which. */
interface Chunk {
  readonly tenants: Cells;
  readonly values: Cells;
  /** Value -> the tenants still without a target of that value. */
  readonly askers: Map<string, Set<string>>;
}

const among = (column: string, cells: Cells): Predicate => {
  const [first, ...rest] = cells.values();
  return rest.length === 0
    ? { column, op: 'eq', value: first }
    : { column, op: 'in', value: [first, ...rest] };
};

/**
 * Each tenant's own target of `edge`. Refuses the write when a tenant has none and another does: the
 * judge accepts a target that is nowhere, so a page that could hide one is never taken for its
 * absence. Read in the write's own transaction: a parent stored a moment before in it is a parent.
 */
export const referenceTargets = async (
  store: DriverRepo<unknown>,
  target: EntityCore,
  tenantColumn: string,
  edge: ReferenceDescription,
  { driver, entity, rows, tenant, tx }: ReferencingWrite,
): Promise<readonly unknown[]> => {
  const column = edge.targetProperty;
  const spell = (property: string, value: unknown): string =>
    keyOf(kindOf(target, property) ?? '', value);
  const orderBy = target.$primaryKey.map((key) => ({ column: key, direction: 'asc' as const }));

  /**
   * Pages of `where` until one is empty, or is `short` of its limit when that may be the end too.
   * `first` is the first page's limit; the rest are as large as a page gets, because only a store
   * that matches loosely, or a writer between two reads, has any.
   */
  const pages = async function* (where: readonly Predicate[], first: number, short: boolean) {
    const seen = new Set<string>();
    let after: readonly unknown[] | undefined;
    for (let limit = first; ; limit = MAX_PAGE_SIZE) {
      const plan = { entity: target.$name, where, orderBy, limit };
      const page = await store.select({ plan, after, limit, tx });
      const before = seen.size;
      for (const row of page) seen.add(rowKey(target, row));
      // The same page again would go on for ever, and what it hides would still be unknown.
      if (page.length > 0 && seen.size === before) {
        const sorted = orderBy[0]?.column ?? column;
        throw driverRowOutOfScope(driver, target.$name, 'select', sorted, 'after');
      }
      yield page;
      if (page.length === 0 || (short && page.length < limit)) return;
      after = orderBy.map((key) => valueAt(page.at(-1), key.column));
    }
  };

  const found: unknown[] = [];
  /** Hands each asker its own row, and answers the values of the rows that are not one. */
  const settle = ({ askers }: Chunk, page: readonly unknown[]): readonly string[] =>
    page.flatMap((row) => {
      const value = spell(column, valueAt(row, column));
      if (askers.get(value)?.delete(spell(tenantColumn, valueAt(row, tenantColumn))) !== true) {
        return [value];
      }
      found.push(row);
      return [];
    });

  for (const chunk of chunksOf(rows, tenant, edge.property, tenantColumn, column, spell)) {
    const { tenants, values, askers } = chunk;
    const own = [among(tenantColumn, tenants), among(column, values)];
    // One more than there can be, so a full page is no answer: each pair is one row at most.
    for await (const page of pages(own, tenants.size * values.size + 1, true)) {
      settle(chunk, page);
    }

    const missing: Cells = new Map([...values].filter(([at]) => (askers.get(at)?.size ?? 0) > 0));
    if (missing.size === 0) continue;
    let pairs = 0;
    for (const at of missing.keys()) pairs += askers.get(at)?.size ?? 0;
    // Asked of everybody. A tenant's own can only be here if it was stored since, one row a pair, so
    // of one row more at least one is somebody else's. The first page refuses or is empty, but for a
    // store that matches loosely: a page of look-alikes answers nothing, however short.
    const elsewhere = new Set<string>();
    for await (const page of pages([among(column, missing)], pairs + 1, false)) {
      for (const at of settle(chunk, page)) elsewhere.add(at);
      for (const at of elsewhere) {
        if ((askers.get(at)?.size ?? 0) > 0) throw sameTenantViolation(entity, edge);
      }
    }
  }
  return found;
};

/**
 * The pairs `rows` name, in reads whose page can hold every row their tenants and values name
 * between them. By tenant: one tenant's thousand values are one read, and so are a thousand
 * tenants' one.
 */
const chunksOf = (
  rows: readonly unknown[],
  tenant: string,
  property: string,
  tenantColumn: string,
  column: string,
  spell: (property: string, value: unknown) => string,
): readonly Chunk[] => {
  const wanted = new Map<string, { readonly whose: unknown; readonly values: Cells }>();
  for (const row of rows) {
    const whose = valueAt(row, tenant);
    const value = valueAt(row, property);
    if (whose == null || value == null) continue;
    const at = spell(tenantColumn, whose);
    const named = wanted.get(at) ?? { whose, values: new Map() };
    named.values.set(spell(column, value), value);
    wanted.set(at, named);
  }
  const chunks: Chunk[] = [];
  let open: Chunk | undefined;
  for (const [tenantAt, { whose, values }] of wanted) {
    for (const [valueAtKey, value] of values) {
      const tenants = (open?.tenants.size ?? 0) + (open?.tenants.has(tenantAt) === true ? 0 : 1);
      const named = (open?.values.size ?? 0) + (open?.values.has(valueAtKey) === true ? 0 : 1);
      if (open === undefined || tenants * named > MAX_TARGETS_PER_READ) {
        open = { tenants: new Map(), values: new Map(), askers: new Map() };
        chunks.push(open);
      }
      open.tenants.set(tenantAt, whose);
      open.values.set(valueAtKey, value);
      const askers = open.askers.get(valueAtKey) ?? new Set<string>();
      open.askers.set(valueAtKey, askers.add(tenantAt));
    }
  }
  return chunks;
};
