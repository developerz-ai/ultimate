// One `ChangeEvent` -> the minimal patches for one subscription, via `@ultimat3/query`'s matcher.
//
// The pre-filter is the load-bearing part. Fanout is affordable only because a change that cannot
// touch a subscription costs three comparisons (entity, tenant, column set) and never reaches the
// matcher. A change touching no registered query costs one predicate check in total.

import { type LiveQuery, match, type Patch } from '@ultimat3/query';
import { isKeyedByTenant, tenantColumnOfTable, tenantIn } from './change-tenant';
import type { ChangeEvent } from './changefeed';
import {
  changedColumns,
  isParsedJsonObject,
  type JsonObject,
  type LiveRow,
  type RowPatch,
  setColumn,
} from './json';
import { recordIn, recordOf, type WindowDiffOptions } from './window-diff';

export interface SubscriptionShape {
  readonly qid: string;
  /** Dependency set: the entities and tags this query reads (`LiveQuery.reads`). */
  readonly entities: readonly string[];
  /** Tenant scope. A change in another tenant is dropped before any predicate runs. */
  readonly orgId: string | null;
  /** Read set. An update touching none of these columns cannot change the result. */
  readonly columns?: readonly string[];
  /**
   * The tables of `entities` whose entity declares a tenant column. A change to one that carries
   * no tenant is refused by a window scoped to an org: its rows belong to SOME tenant, and which
   * one is unknown. Every window the registry builds names them (`queryEntry`).
   */
  readonly tenantTables?: readonly string[];
}

export interface BridgeResult {
  readonly patches: readonly RowPatch[];
  /**
   * The window lost a row and the tail is unknown: the subscriber must re-read rather than guess.
   * Handled as a re-snapshot, which is exactly the fallback the reconnect budget already pays for.
   */
  readonly refill: boolean;
  /**
   * The rows moved, and what they are now is the read's to say: the window is read on this change,
   * and what moved goes out as patches (`live-reread.ts`). `refill` beside it is for a caller that
   * knows only that.
   */
  readonly reread?: true;
}

export const NO_CHANGE: BridgeResult = { patches: [], refill: false };

export interface IncrementalMatcher {
  readonly entities: readonly string[];
  /** Its windows are read on a change (`BridgeResult.reread`), never patched from what it carries. */
  readonly byRead?: boolean;
  /** `rows` is the query's current *pre-policy* window, shared by every subscriber of the qid. */
  match(change: ChangeEvent, rows: readonly LiveRow[]): BridgeResult;
}

/** The cheap pre-filter. Pure, and the only thing that runs for a change nobody subscribed to. */
export function canAffect(shape: SubscriptionShape, change: ChangeEvent): boolean {
  if (!shape.entities.includes(change.table)) return false;
  if (shape.orgId !== null && shape.orgId !== change.orgId) {
    if (change.orgId !== null) return false;
    // Fail closed: a tenanted table's row with no tenant is no evidence it is this org's. Except a
    // DELETE — under REPLICA IDENTITY DEFAULT its old image is the key alone, so it never names a
    // tenant — which `bridgeChange` turns into a patch only for an id this window already holds.
    if (change.op !== 'delete' && shape.tenantTables?.includes(change.table)) return false;
  }
  if (shape.columns && change.op === 'update' && change.after !== null) {
    const touched = Object.keys(changedColumns(change.before, change.after));
    if (touched.length > 0 && !touched.some((column) => shape.columns?.includes(column)))
      return false;
  }
  return true;
}

/** The rows' ids, made once per window as it stands: this is asked of every change to every tenant. */
const idsOf = new WeakMap<readonly LiveRow[], ReadonlySet<string>>();

function holds(rows: readonly LiveRow[], id: string): boolean {
  let ids = idsOf.get(rows);
  if (ids === undefined) {
    ids = new Set(rows.map((row) => row.id));
    idsOf.set(rows, ids);
  }
  return ids.has(id);
}

/**
 * Whether an update took a row out of the window's tenant: it is another's now, or no tenant's.
 * `perhaps` where the feed does not say whose it was and the window holds a row of that id. Under the
 * default replica identity the old row is not in the stream, unless a column of the key changed: a table
 * keyed by its tenant therefore says so of every move, and an update that does not is no move.
 */
export function leftTenant(
  { orgId, entities }: SubscriptionShape,
  { table, op, orgId: now, before, after }: ChangeEvent,
  rows: readonly LiveRow[],
): boolean | 'perhaps' {
  if (orgId === null || op !== 'update' || now === orgId || !entities.includes(table)) return false;
  const column = tenantColumnOfTable(table);
  if (column === null) return false;
  if (before !== null && before[column] !== undefined) return tenantIn(column, before) === orgId;
  if (isKeyedByTenant(table)) return false;
  const held = [before, after].some((row) => row !== null && holds(rows, row.id));
  return held && 'perhaps';
}

/** Pre-filter, then match. Returns `null` for "skip this subscription" — the common case. */
export function bridgeChange(
  shape: SubscriptionShape,
  incremental: IncrementalMatcher,
  told: ChangeEvent,
  rows: readonly LiveRow[],
): BridgeResult | null {
  const left = leftTenant(shape, told, rows);
  if (left === 'perhaps') return { patches: [], refill: true, reread: true };
  // Whatever the row holds by now, here it is a row deleted.
  const change: ChangeEvent = left
    ? { ...told, op: 'delete', after: null, orgId: shape.orgId }
    : told;
  if (!canAffect(shape, change)) return null;
  const result = heldDeletesOnly(incremental.match(change, rows), rows);
  return result.patches.length === 0 && !result.refill ? null : result;
}

/**
 * A delete names a row by id, and only a window holding that id has anything to remove. Asked here
 * of EVERY matcher's answer, `patchFromChange`'s included, because a delete's tenant may be unknown
 * (`canAffect`): a window holds its own tenant's rows alone, so another tenant's ids never leave.
 */
function heldDeletesOnly(result: BridgeResult, rows: readonly LiveRow[]): BridgeResult {
  const patches = result.patches.filter((patch) => patch.op !== 'delete' || holds(rows, patch.id));
  return patches.length === result.patches.length ? result : { ...result, patches };
}

/** Default derivation, used by matchers that only answer "affected" without describing the delta. */
export function patchFromChange(change: ChangeEvent): RowPatch | null {
  // A truncate names no row, so there is no patch — the window is re-read (`live-fanout.ts`).
  if (change.op === 'truncate') return null;
  if (change.op === 'delete') {
    const id = change.before?.id;
    return id === undefined ? null : { op: 'delete', id, row: null, lsn: change.lsn };
  }
  const after = change.after;
  if (after === null) return null;
  const row: JsonObject =
    change.op === 'insert' ? after : { id: after.id, ...changedColumns(change.before, after) };
  return { op: change.op === 'insert' ? 'insert' : 'update', id: after.id, row, lsn: change.lsn };
}

/**
 * The seam to `@ultimat3/query`. Everything else in this package talks to `IncrementalMatcher`, so
 * swapping the matcher — or adopting an external protocol's, per the risk register — touches this
 * function only.
 *
 * It decides WHETHER the window moved. What its rows are then is the read's to say: a `ChangeEvent`
 * carries what is stored, and `sql` may mask, shorten or compute any of it, or leave it out of some
 * rows, and nothing in a `LiveQuery` tells. Nor that a row which leaves changes none of those that
 * stay: each may say how many there are. `projection` is for a caller that knows better: its read
 * hands these columns on as they are stored, in every row, so a patch may be cut from the change.
 * `query({ live: true })` passes none.
 */
export function matcherFor(live: LiveQuery, projection?: () => Projection): IncrementalMatcher {
  return {
    entities: live.reads,
    byRead: projection === undefined,
    match: (change, rows) => {
      // Every row of a relation this query reads is gone: the window cannot be patched, only
      // replaced. `refill` is the matcher's word for exactly that.
      if (change.op === 'truncate') return { patches: [], refill: true };
      const row = change.after ?? change.before;
      if (!row) return NO_CHANGE;
      const patches = match<LiveRow>(live.name, live.shape, rows, {
        entity: change.table,
        op: change.op,
        row,
        ...(change.before === null ? {} : { before: change.before }),
      });
      return toBridgeResult(patches, change, projection?.());
    },
  };
}

/**
 * The columns a result set carries as they are stored. `undefined` means nobody vouched for any, and
 * then nothing is told out of a change: the window is read (`BridgeResult.reread`).
 */
export type Projection = ReadonlySet<string> | undefined;

/** The projection a window's own rows describe. Empty window, no answer. */
export const projectionOf = (rows: readonly LiveRow[]): Projection =>
  rows[0] === undefined ? undefined : new Set(Object.keys(rows[0]));

/**
 * One row, restricted to the columns the result set carries.
 *
 * A `ChangeEvent` carries the whole TABLE row — that is what logical replication emits and what an
 * `entity.row` event carries — while a live query's result set is whatever its `sql` returned.
 * Sending the change row through unnarrowed put every column of the table on the socket, including
 * the ones a projection exists to withhold: `examples/dummy`'s feed projects ten columns and a
 * single publish delivered `body` to every subscriber. The per-subscriber gate cannot help — it
 * decides whether a ROW is delivered, never which of its columns.
 *
 * `id` always survives: it is the row's identity on the wire, and `applyToWindow` and every client
 * store key by it.
 */
export function narrowRow(row: JsonObject, projection: ReadonlySet<string>): JsonObject {
  const out: JsonObject = {};
  for (const key of Object.keys(row)) {
    if (key === 'id' || projection.has(key)) setColumn(out, key, row[key]);
  }
  return out;
}

/** `Patch<LiveRow>` (add/update/remove/refill, positional) -> the wire's `RowPatch`. */
export function toBridgeResult(
  patches: readonly Patch<LiveRow>[],
  change: ChangeEvent,
  projection?: Projection,
): BridgeResult {
  if (patches.length === 0) return NO_CHANGE;
  if (projection === undefined) return { patches: [], refill: true, reread: true };
  const out: RowPatch[] = [];
  let refill = false;
  for (const patch of patches) {
    switch (patch.kind) {
      case 'add':
        out.push({
          op: 'insert',
          id: patch.row.id,
          row: narrowRow(patch.row, projection),
          lsn: change.lsn,
          index: patch.position,
        });
        break;
      case 'update':
        out.push({
          op: 'update',
          id: patch.row.id,
          row: narrowRow(
            { id: patch.row.id, ...changedColumns(change.before, patch.row) },
            projection,
          ),
          lsn: change.lsn,
          index: patch.position,
        });
        break;
      case 'remove':
        out.push({ op: 'delete', id: patch.id, row: null, lsn: change.lsn, index: patch.position });
        break;
      case 'refill':
        refill = true;
        break;
    }
  }
  return { patches: out, refill };
}

/**
 * Applies patches to the shared pre-policy window so the matcher sees the current result set. With
 * `rowKey`, to the record each is about, where two may share an `id`.
 */
export function applyToWindow(
  rows: readonly LiveRow[],
  patches: readonly RowPatch[],
  rowKey: WindowDiffOptions['rowKey'] = null,
): LiveRow[] {
  const next = [...rows];
  const named = (row: LiveRow): string => recordOf(row, rowKey);
  for (const patch of patches) {
    const record = rowKey === null ? patch.id : recordIn(patch);
    const index = next.findIndex((row) => named(row) === record);
    if (patch.op === 'delete') {
      if (index >= 0) next.splice(index, 1);
      continue;
    }
    if (patch.row === null) continue;
    const current = index >= 0 ? next[index] : undefined;
    const merged: LiveRow = { ...(current ?? {}), ...patch.row, id: patch.id };
    if (index >= 0) next[index] = merged;
    else if (patch.index !== undefined) next.splice(patch.index, 0, merged);
    else next.push(merged);
  }
  return next;
}

/** Accepts a foreign matcher's patch shape and lands it on the wire shape. Defensive by design. */
export function normalizePatch(candidate: unknown, change: ChangeEvent): RowPatch | null {
  if (candidate === null || candidate === undefined || candidate === false) return null;
  if (candidate === true) return patchFromChange(change);
  if (!isParsedJsonObject(candidate)) return null;
  const op = candidate['op'];
  if (op !== 'insert' && op !== 'update' && op !== 'delete') return patchFromChange(change);
  const id = candidate['id'];
  const rowValue = candidate['row'];
  const index = candidate['index'];
  const base: RowPatch = {
    op,
    id: typeof id === 'string' ? id : (change.after?.id ?? change.before?.id ?? ''),
    row: op === 'delete' ? null : isParsedJsonObject(rowValue) ? rowValue : (change.after ?? null),
    lsn: typeof candidate['lsn'] === 'string' ? candidate['lsn'] : change.lsn,
  };
  if (base.id === '') return null;
  return typeof index === 'number' ? { ...base, index } : base;
}
