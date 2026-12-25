// Single responsibility: collapse the point lookups one request issues in the same microtask into a
// single `where id in (…)`, and hand a lookup a page already answered straight to the preload.
//
// A list that resolves an author per row is the N+1 this removes, and it removes it without adding
// a second way to read — `findById` keeps its signature and its meaning, and pays for one round
// trip instead of one per row.

import { type Ctx, tryUseContext } from '@ultimat3/core';
import { type DbClient, readsPrimary } from '@ultimat3/db';
import {
  type Answer,
  type KeyColumn,
  keyOf,
  type PointRead,
  readByIds,
  scopeKey,
  statementChunks,
} from './batch-read';
import type { EntityCore } from './entity';
import { preloadedFindById } from './jit-preload';
import { physicalName } from './pg-row';
import type { ReadShape } from './pg-sql';
import type { QueryPlan } from './tenancy';

/** One caller's lookup: the row it asked for, and the two ends of the promise it is holding. */
interface Pending {
  readonly id: unknown;
  /** What the answer will be filed under — `keyOf(id)`, not the id itself. */
  readonly key: string;
  readonly row: Promise<unknown>;
  readonly settle: (row: unknown) => void;
  readonly fail: (error: unknown) => void;
}

/** One statement in the making: the ids collected so far, and the read that will send them. */
interface Batch {
  /** Two lookups share a statement only when they read from the same place. */
  readonly client: DbClient;
  /** Keyed by `String(id)`, so the same id asked for twice is one bind and one row. */
  readonly pending: Map<string, Pending>;
  readonly load: (ids: readonly unknown[]) => Promise<ReadonlyMap<string, Answer>>;
}

/**
 * Per request, keyed by ctx identity, so a batch dies with the request that opened it — the shape
 * `@ultimat3/query`'s request memo has one tier up. `entity` cannot import that one (tier 2 to
 * tier 3 is upward), so it owns this one.
 */
const requests = new WeakMap<object, Map<string, Batch>>();

const batchesFor = (ctx: Ctx): Map<string, Batch> => {
  const key: object = ctx;
  const existing = requests.get(key);
  if (existing !== undefined) return existing;
  const created = new Map<string, Batch>();
  requests.set(key, created);
  return created;
};

const pendingFor = (id: unknown, key: string): Pending => {
  // The executor runs synchronously, so both are assigned before this returns. TypeScript cannot
  // see through the callback, which is all the definite assignments claim.
  let settle!: (row: unknown) => void;
  let fail!: (error: unknown) => void;
  const row = new Promise<unknown>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return { id, key, row, settle, fail };
};

const openBatch = (
  batches: Map<string, Batch>,
  key: string,
  client: DbClient,
  load: Batch['load'],
): Batch => {
  const batch: Batch = { client, pending: new Map(), load };
  batches.set(key, batch);
  // The window is one microtask: every lookup issued before the current synchronous run ends
  // shares this statement. It closes here, before the statement is sent, so a lookup arriving
  // mid-flight opens the next batch instead of joining ids already on the wire.
  queueMicrotask(() => {
    if (batches.get(key) === batch) batches.delete(key);
    // `flush` settles every caller itself, so a rejection escaping it has nobody left to hand it
    // to — and an unhandled rejection ends the Bun process, which turns one bad batch into the
    // whole node. Nothing is swallowed here that a caller was not already given.
    void flush(batch).catch(() => undefined);
  });
  return batch;
};

const flush = async (batch: Batch): Promise<void> => {
  const waiting = [...batch.pending.values()];
  batch.pending.clear();
  try {
    // One statement at a time: a batch wide enough to split must not take the pool with it.
    for (const chunk of statementChunks(waiting)) {
      try {
        const answers = await batch.load(chunk.map((entry) => entry.id));
        for (const entry of chunk) {
          const answer = answers.get(entry.key);
          // An id the statement did not answer for is a row that is not there — `findById`'s
          // `null`, never a rejection, and never another caller's row.
          if (answer === undefined) entry.settle(null);
          else if ('error' in answer) entry.fail(answer.error);
          else entry.settle(answer.row);
        }
      } catch (error) {
        // The statement failed for a reason that is the statement's — a refused VALUE never
        // reaches here: `readByIds` re-sends around it and files that failure under its own id
        // (`batch-read.ts`). Every entry was returned to a caller, so none goes unhandled.
        for (const entry of chunk) entry.fail(error);
      }
    }
  } catch (error) {
    // Every promise in `waiting` was handed to a caller before this batch was ever scheduled, so
    // anything escaping the loop above — `statementChunks` itself, or whatever a later edit puts
    // beside it — would leave them awaiting a row that can no longer arrive. Unsettled forever is
    // strictly worse than failed: a rejection is a stack trace, a hang is a request that never
    // answers. Failing an entry an earlier chunk already settled is a no-op, so this is safe over
    // the whole list. `jit-preload.ts` gets the same property by construction, settling with an
    // `Answer` rather than a rejection; this path has a real promise per caller and cannot.
    for (const entry of waiting) entry.fail(error);
  }
};

/**
 * The shared read this lookup joins, or `undefined` when there is none to join: no request in
 * scope, a composite key, a scope this cannot compare, or a client the open batch does not read
 * from. Declining is always correct — the caller sends the one statement it always sent.
 *
 * Two shapes, one seam. A page already read answers first (one statement for a whole sequential
 * loop), and what no page can answer joins the microtask batch.
 */
export const coalesceFindById = <Row>(
  entity: EntityCore<Row>,
  client: DbClient,
  plan: QueryPlan,
  shape: ReadShape,
  id: unknown,
): Promise<Row | null> | undefined => {
  const ctx = tryUseContext();
  const [keyColumn] = entity.$primaryKey;
  const declared = keyColumn === undefined ? undefined : entity.$columns[keyColumn];
  if (
    ctx === undefined ||
    keyColumn === undefined ||
    declared === undefined ||
    entity.$primaryKey.length !== 1
  ) {
    return undefined;
  }
  // A seek positions a page, never a point lookup. If one ever reaches here the statement is not
  // the one this batches.
  if (shape.seek !== undefined) return undefined;
  const at = plan.where.findIndex(
    (predicate) =>
      predicate.column === keyColumn && predicate.op === 'eq' && predicate.value === id,
  );
  if (at === -1) return undefined;
  const scoped: QueryPlan = { ...plan, where: plan.where.filter((_, index) => index !== at) };
  const scope = scopeKey(entity, scoped, shape);
  if (scope === undefined) return undefined;
  // A batch is sent by whoever opened it. One bound for a replica may not answer a read that asked
  // for the primary, so the two never share one.
  const key = readsPrimary() ? scope : `${scope} on a replica`;

  const keyColumnRef: KeyColumn = {
    property: keyColumn,
    column: physicalName(entity, keyColumn),
    kind: declared.$meta.kind,
  };
  const read: PointRead<Row> = { entity, client, scoped, shape, key: keyColumnRef };
  // A page whose foreign keys this id is one of answers for every row of that page at once, which
  // is the only thing that batches a `for … of` loop: its `await` already ended the microtask.
  const preloaded = preloadedFindById<Row>(ctx, read, key, id);
  if (preloaded !== undefined) return preloaded;

  const batches = batchesFor(ctx);
  const open = batches.get(key);
  // A pinned client and the ambient pool are two places to read from, and a batch is one
  // statement: a lookup that does not share the open batch's client sends its own.
  if (open !== undefined && open.client !== client) return undefined;
  const batch = open ?? openBatch(batches, key, client, (ids) => readByIds(read, ids));

  const filedAt = keyOf(keyColumnRef.kind, id);
  const already = batch.pending.get(filedAt);
  const pending = already ?? pendingFor(id, filedAt);
  if (already === undefined) batch.pending.set(filedAt, pending);
  // One batch is one entity — the key fixed that before the batch existed — so this re-attaches
  // the row type the store erased rather than asserting anything new about it.
  return pending.row as Promise<Row | null>;
};
