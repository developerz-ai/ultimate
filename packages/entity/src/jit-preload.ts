// Single responsibility: the sibling-aware preload. A point lookup whose id is a foreign key on a
// page already read resolves that key for EVERY row of the page in one statement, and the rest of
// the loop is served from memory. A sequential `for … of` loop awaits between iterations, so its
// lookups never share a microtask and the coalescer cannot see them; this is what batches them.
//
// The trigger carries an id, not a row, so what a page leaves behind is an index of its foreign
// key VALUES rather than a map keyed by row identity: an id is a thing that can be looked up in
// it, and a page therefore costs its keys rather than its rows. That was true PER PAGE and false
// across them until `MAX_SIBLING_KEYS` — the store outlives every page and dies with the ctx,
// which for a job is the whole attempt, so both maps here are bounded and evict the oldest page.
//
// The scope guard is a security boundary, not a tuning knob. A preloaded row is served only to a
// lookup with the same scope key, the same client and no write since — to ANY entity, because the
// database rewrites rows the statement never named — and only while it is fresh
// (`preload-freshness.ts`: another process writes too). Anything else reads the statement it
// always read.

import type { Ctx } from '@ultimat3/core';
import { tryUseContext } from '@ultimat3/core';
import type { DbClient } from '@ultimat3/db';
import {
  type Answer,
  keyOf,
  MAX_IDS_PER_STATEMENT,
  type PointRead,
  readByIds,
  statementChunks,
} from './batch-read';
import { columnFor } from './column';
import type { EntityCore } from './entity';
import {
  isFresh,
  type Opened,
  openedNow,
  type TransactionTrail,
  transactionEnded,
} from './preload-freshness';

/** The rows one page's worth of foreign keys resolved to, under one scope. */
interface Bucket {
  /** Where the rows were read from. A pinned client and the ambient pool are two places. */
  readonly client: DbClient;
  /** The store's writes when the bucket was opened. A later write makes every row of it stale. */
  readonly generation: number;
  /** When it was opened: age, and sooner a cache bust since, makes it stale too. */
  readonly opened: Opened;
  /** Never rejects: a failure is an `Answer`, so an id nobody asks for cannot go unhandled. */
  readonly rows: Map<string, Promise<Answer>>;
  /** How many ids of a page the next statement may read; see `REOPENED_WIDTH`. */
  width: number;
}

interface Store extends TransactionTrail {
  /** `[targetEntity, targetProperty]` -> id key -> every id the page carried for that key. */
  readonly siblings: Map<string, Map<string, readonly unknown[]>>;
  /** Scope key -> the rows preloaded under it. */
  readonly preloaded: Map<string, Bucket>;
  /**
   * Writes this request has issued, to any entity. ONE counter, not one per entity: a
   * `countedIn` trigger rewrites the parent of the row inserted, an `onDelete` cascade or
   * `set null` the children of the row deleted, and an app's own trigger anything at all — a
   * write's statement names its entity, never every row it moves.
   */
  writes: number;
}

/**
 * Per request, keyed by ctx identity, so a page's siblings and everything preloaded from them die
 * with the request that read them — the shape the microtask coalescer's store has, one file over.
 */
const requests = new WeakMap<object, Store>();

const storeFor = (ctx: Ctx): Store => {
  const key: object = ctx;
  const existing = requests.get(key);
  if (existing !== undefined) return existing;
  const created: Store = {
    siblings: new Map(),
    preloaded: new Map(),
    writes: 0,
    inTransaction: false,
  };
  requests.set(key, created);
  return created;
};

/**
 * How many id keys ONE edge may hold, and how many rows one bucket may keep — a few pages' worth,
 * the way `MAX_IDS_PER_STATEMENT` bounds a statement.
 *
 * `MAX_IDS_PER_STATEMENT` bounded the statement and nothing bounded the STORE: every page merged
 * its keys in and the store died only with the ctx, which for a job is the whole attempt. Measured
 * at 1,000 pages x 1,000 rows with distinct foreign keys, rows dropped after each call and
 * `Bun.gc(true)` either side: **159.3 MB retained**, against 2.7 MB with the tagging off — so a
 * 12M-row `backfill()` retains ~2 GB and OOMs the worker on the DEFAULT configuration, since
 * `jitPreload` defaults to true and `backfill()` names no driver option.
 *
 * Four statements' worth. The keys of one page are filed contiguously, so the survivors are the
 * newest pages' and the arrays every evicted key referenced go with them — which is what makes the
 * bound a bound on bytes and not only on entries. Past it a lookup DECLINES, and declining is the
 * old behaviour everywhere else in this file: the caller reads the statement it always read.
 */
export const MAX_SIBLING_KEYS = MAX_IDS_PER_STATEMENT * 4;

/**
 * The first page of ids is read whole. Rows gone stale are read back 8 at a time, then 64, then 512,
 * then all a bucket holds: a loop that writes, or fills a cache entry, on every iteration and looks
 * two rows up in it read the whole page once per iteration, the page's rows squared.
 */
const REOPENED_WIDTH = 8;
/** Each later read of the same page asks for this many times the ids of the last. */
const WIDENS_BY = 8;

/**
 * Newest wins, oldest goes. A `Map` iterates in insertion order, so its first key is the oldest
 * page's — and the page a sequential `for … of` loop is walking is the newest one, which is the
 * only page this store exists to answer for. Re-filed rather than overwritten, so a key a later
 * page carries again moves to the newest end instead of ageing out under it.
 */
const remember = <V>(index: Map<string, V>, key: string, value: V, cap: number): void => {
  index.delete(key);
  index.set(key, value);
  while (index.size > cap) {
    const oldest = index.keys().next();
    if (oldest.done === true) return;
    index.delete(oldest.value);
  }
};

/** Both ends of the edge: a key pointing at another column of the same entity is another edge. */
const siblingKey = (targetEntity: string, targetProperty: string): string =>
  JSON.stringify([targetEntity, targetProperty]);

/** TEST SEAM: id keys this request is holding, across every edge. A bound nothing can observe is a
 * bound nothing can pin, and `MAX_SIBLING_KEYS` is the number this answers against. */
export const siblingKeysHeld = (ctx: Ctx): number => {
  const store = requests.get(ctx);
  if (store === undefined) return 0;
  let held = 0;
  for (const index of store.siblings.values()) held += index.size;
  return held;
};

/**
 * What a page of rows leaves behind: for each foreign key it declares, the distinct values that
 * page carried, filed under every one of them. A later `findById` for any of those values is a
 * lookup this page can answer for all of them.
 *
 * Values only. Rows are not held, so a page read early in a long request costs its keys and not
 * its rows, and a group of one still counts — a hundred posts by one author is one statement for
 * the whole loop rather than a hundred.
 */
export const tagSiblings = <Row>(entity: EntityCore<Row>, rows: readonly Row[]): void => {
  const ctx = tryUseContext();
  // No request, no store: a job or a script reads the statement it always read. Asked first —
  // resolving the foreign keys is a pass over the columns, and nothing would read the answer.
  if (ctx === undefined) return;
  // Said of a page that leaves nothing behind too: it may be all a transaction read, and unseen, the
  // transaction's end was no end — a row preloaded before it was served after its raw write.
  const opened = requests.get(ctx);
  if (opened !== undefined) settleTransaction(opened);
  if (rows.length === 0) return;
  const references = entity.$references();
  if (references.length === 0) return;
  const store = storeFor(ctx);
  if (store !== opened) settleTransaction(store);
  for (const reference of references) {
    // The declaring column's own kind: a foreign key mirrors the key it points at, and a value is
    // filed here exactly as `findById` will spell it when it comes looking.
    const kind = columnFor(entity.$columns, reference.property)?.$meta.kind;
    if (kind === undefined) continue;
    const ids: unknown[] = [];
    const keys = new Set<string>();
    for (const row of rows) {
      const value = (row as Record<string, unknown>)[reference.property];
      // A nullable key that resolved to nothing is data, not a row to go looking for.
      if (value === null || value === undefined) continue;
      const key = keyOf(kind, value);
      if (keys.has(key)) continue;
      keys.add(key);
      ids.push(value);
    }
    if (ids.length === 0) continue;
    const at = siblingKey(reference.targetEntity, reference.targetProperty);
    const index = store.siblings.get(at) ?? new Map<string, readonly unknown[]>();
    for (const key of keys) remember(index, key, ids, MAX_SIBLING_KEYS);
    store.siblings.set(at, index);
  }
};

/**
 * A write makes every preloaded row stale — of every entity, since the database may rewrite rows
 * of another (`Store.writes`) — so no bucket open before it is read again. Called before the
 * statement goes out: a row read back afterwards is the row the write left, and one read
 * concurrently with it was concurrent either way.
 */
export const forgetPreloaded = (): void => {
  const ctx = tryUseContext();
  if (ctx === undefined) return;
  const store = requests.get(ctx);
  if (store === undefined) return;
  store.writes += 1;
};

/** A transaction that ended counts as a write: see `transactionEnded`. */
const settleTransaction = (store: Store): void => {
  if (transactionEnded(store)) store.writes += 1;
};

/** No write by this request since, and still fresh by `preload-freshness.ts`. */
const isCurrent = (store: Store, bucket: Bucket): boolean =>
  bucket.generation === store.writes && isFresh(bucket.opened);

/** The bucket this lookup may be served from: a current one, opened on this client. */
const usableBucket = <Row>(
  store: Store,
  read: PointRead<Row>,
  scope: string,
): Bucket | undefined => {
  const open = store.preloaded.get(scope);
  if (open === undefined) return undefined;
  return open.client === read.client && isCurrent(store, open) ? open : undefined;
};

const emptyBucket = <Row>(store: Store, read: PointRead<Row>, width: number): Bucket => ({
  width,
  client: read.client,
  generation: store.writes,
  opened: openedNow(forgetPreloaded),
  rows: new Map<string, Promise<Answer>>(),
});

type Settlers = ReadonlyMap<string, (answer: Answer) => void>;

/** One statement at a time: a page wide enough to split must not take the pool with it. */
const fill = async <Row>(
  read: PointRead<Row>,
  ids: readonly unknown[],
  settlers: Settlers,
): Promise<void> => {
  for (const chunk of statementChunks(ids)) {
    let answers: ReadonlyMap<string, Answer>;
    try {
      answers = await readByIds(read, chunk);
    } catch (error) {
      // The statement failed for a reason that is the statement's, so it fails for everyone it was
      // widened to cover. A refused VALUE is not that: `readByIds` isolates the id that carried it
      // (`batch-read.ts`), so the rest are answered as their own statement would have been.
      for (const id of chunk) settlers.get(keyOf(read.key.kind, id))?.({ error });
      continue;
    }
    for (const id of chunk) {
      const at = keyOf(read.key.kind, id);
      // An id the statement did not answer for is a row that is not there — `findById`'s null.
      settlers.get(at)?.(answers.get(at) ?? { row: null });
    }
  }
};

/**
 * The statement, and one promise per id it will answer for. Only the ids the bucket does not
 * already hold are read: a second lookup into a page it already resolved is memory, not a wire.
 */
const preload = <Row>(read: PointRead<Row>, bucket: Bucket, ids: readonly unknown[]): void => {
  const settlers = new Map<string, (answer: Answer) => void>();
  const wanted: unknown[] = [];
  for (const id of ids) {
    const at = keyOf(read.key.kind, id);
    if (bucket.rows.has(at)) continue;
    // The executor runs synchronously, so `settle` is assigned before the promise is stored.
    let settle!: (answer: Answer) => void;
    const answer = new Promise<Answer>((resolve) => {
      settle = resolve;
    });
    // Bounded for the reason the sibling index is: a bucket holds ROWS, so a long request that
    // preloads page after page retains every row it ever resolved. An evicted entry still settles
    // — `fill` holds its own settler — and a lookup that no longer finds one reads its own
    // statement, which is what it would have read had no page indexed the id at all.
    remember(bucket.rows, at, answer, MAX_SIBLING_KEYS);
    settlers.set(at, settle);
    wanted.push(id);
  }
  // Nothing awaits this: an id nobody asks for still settles, and it settles with an `Answer`
  // rather than a rejection, so a failed statement cannot go unhandled.
  void fill(read, wanted, settlers);
};

/**
 * The ids a bucket can KEEP, from the one asked for onward. The bucket holds `MAX_SIBLING_KEYS`
 * rows, so preloading a wider page read every id and then evicted the oldest — measured, 2,500
 * ids read to keep 2,000. A sequential loop walks forward, so the window starts at this lookup.
 */
const keptWindow = <Row>(
  read: PointRead<Row>,
  ids: readonly unknown[],
  filedAt: string,
  width: number,
): readonly unknown[] => {
  if (ids.length <= width) return ids;
  const start = Math.max(
    0,
    ids.findIndex((id) => keyOf(read.key.kind, id) === filedAt),
  );
  return ids.slice(start, start + width);
};

const answered = <Row>(answer: Promise<Answer>): Promise<Row | null> =>
  answer.then((settled) =>
    'error' in settled ? Promise.reject(settled.error) : (settled.row as Row | null),
  );

/**
 * The row this lookup is served from a page already read, or `undefined` when no page can answer
 * it: nothing read in this request, an id that is no page's foreign key, a write since, or
 * another client. Declining is always correct — the caller reads the statement it always read.
 */
export const preloadedFindById = <Row>(
  ctx: Ctx,
  read: PointRead<Row>,
  scope: string,
  id: unknown,
): Promise<Row | null> | undefined => {
  const store = requests.get(ctx);
  if (store === undefined) return undefined;
  settleTransaction(store);
  const filedAt = keyOf(read.key.kind, id);
  const bucket = usableBucket(store, read, scope);
  const already = bucket?.rows.get(filedAt);
  if (already !== undefined) return answered<Row>(already);
  const ids = store.siblings.get(siblingKey(read.entity.$name, read.key.property))?.get(filedAt);
  if (ids === undefined) return undefined;
  const stale = store.preloaded.get(scope);
  if (bucket === undefined && stale !== undefined && !isCurrent(store, stale)) {
    // Stale since this scope last preloaded. Declined, not re-preloaded: a loop that writes on
    // every iteration would otherwise re-read the rest of the page each time — the page's rows
    // squared. The empty bucket lets the first lookup after a write-free stretch preload again.
    store.preloaded.set(scope, emptyBucket(store, read, REOPENED_WIDTH));
    return undefined;
  }
  const target = bucket ?? emptyBucket(store, read, MAX_SIBLING_KEYS);
  store.preloaded.set(scope, target);
  preload(read, target, keptWindow(read, ids, filedAt, target.width));
  target.width = Math.min(target.width * WIDENS_BY, MAX_SIBLING_KEYS);
  const answer = target.rows.get(filedAt);
  return answer === undefined ? undefined : answered<Row>(answer);
};
