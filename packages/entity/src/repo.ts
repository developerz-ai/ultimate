// The repository seam. Two rules are structural rather than advisory:
//
//  1. `tx` is an explicit parameter on every write, so the transactional outbox can join the
//     request's transaction instead of opening its own and losing atomicity.
//  2. Pagination is cursor-only. OFFSET is wrong under concurrent writes: a row inserted or
//     deleted before the offset shifts every later page, so a client paging through a live
//     table silently skips and repeats rows. A keyset cursor is stable because it names a
//     position in the sort order, not a row count.

import type { Page } from '@ultimat3/core';
import type { AggregateFn } from './aggregate';
import type { AggregateBySpec } from './aggregate-by';
import type { LatestBySpec } from './latest-by';
import type { CountByOptions, MeasureMap } from './measures';
import type { RowUpdate } from './patch-increment';
import type { Predicate, SortKey } from './tenancy';
import type { SeriesPoint, SeriesSpec } from './time-bucket';
import type { IdOf, RowPatch, RowWrite } from './types';

export interface Tx {
  readonly id: string;
  /** Registered by drivers so a failed transaction can undo in-memory effects. */
  onRollback(undo: () => void): void;
  /**
   * Run once the transaction COMMITS, never on rollback. Optional so a hand-written `Tx` still
   * satisfies the type; without it, work registered here runs immediately (the pre-22 behaviour).
   */
  onCommit?(effect: () => void): void;
}

/**
 * A hold's options: `RepoOptions` without `tx`. A hold is taken in the transaction the call runs
 * in, never one it names, so no driver can lock in one scope and release with another.
 */
export type HoldOptions = Omit<RepoOptions, 'tx'> & {
  readonly tx?: never;
  /**
   * Held beside everybody else who holds the key shared, and by nobody while another has it alone,
   * as `lockKey` and a hold without this do. For work that only needs what the key guards to stay
   * as it is. Default `false`.
   */
  readonly shared?: boolean;
};

export interface RepoOptions {
  readonly tx?: Tx;
  /**
   * The tenant, and never the authority for it: inside a request the plan is scoped to the acting
   * actor's org whether this is passed or not, and a value that disagrees with the actor is
   * `X_TENANCY_ACTOR_MISMATCH` rather than the tenant the query runs under. It is still required
   * outside every request context — a script has no actor to derive from.
   */
  readonly orgId?: string;
}

/** What `upsertAll` does with a row that lands on one already stored. */
export interface UpsertArgs<T = unknown> extends RepoOptions {
  /**
   * The unique constraint a collision is judged against, named as entity properties — never a
   * constraint name, which is a migration artefact this layer cannot resolve. At least one column:
   * "any constraint" is not something a caller can reason about.
   */
  readonly onConflict: readonly (keyof T & string)[];
  /**
   * `'update'` (the default) overwrites the stored row with the incoming values, except the
   * conflict target and the primary key. `'nothing'` leaves the stored row exactly as it is and
   * omits it from the result, so the result is always "the rows this call wrote".
   */
  readonly onMatch?: 'update' | 'nothing';
  /**
   * What a collision overwrites, when the rows cannot say it: `db.*.upsertAll` sets this from what
   * the caller's rows named, plus `onUpdateNow()` columns, because `$parse` fills every column
   * before a row reaches a repository and an unnamed one would otherwise reset the stored value.
   * The conflict target, the primary key and the soft-delete stamp stay spared. Absent, every
   * column the rows write.
   */
  readonly overwrites?: readonly (keyof T & string)[];
}

/**
 * A filtered write's options: `RepoOptions`, plus the predicates a CHAIN carries
 * (`db.x.where(…).andWhere(…).update(patch)`). They AND with the equality filter, every guard
 * applies to the union, and an empty union is `X_WRITE_UNFILTERED` — so a repository that ignores
 * `where` refuses the chain's empty filter rather than reading it as every row.
 */
export interface FilteredWriteOptions extends RepoOptions {
  readonly where?: readonly Predicate[];
}

/** One row of `updateMany`: the row's id and what it becomes. */
export interface UpdateManyRow<T = unknown> {
  readonly id: IdOf<T>;
  readonly patch: RowPatch<T>;
}

/**
 * `findById`'s options: `RepoOptions`, plus the one knob a point READ has and a write must not.
 *
 * `includeDeleted` lives here and deliberately NOT on `RepoOptions`. It has always been honoured
 * on this path — `idPlan` spreads the options straight into `FindManyArgs`, and both drivers read
 * `args.includeDeleted === true` — but `RepoOptions` never declared it, so the only documented way
 * to read a soft-deleted row by its id did not typecheck. Putting it on `RepoOptions` instead would
 * have offered it to `update(id, patch)` and `delete(id)`, which reach the same `idPlan`: that is
 * the resurrection those two carry `deleted_at is null` to refuse.
 */
export interface FindByIdOptions extends RepoOptions {
  /** Soft-deleted rows are hidden unless the caller asks for them. */
  readonly includeDeleted?: boolean;
}

export interface FindManyArgs extends FindByIdOptions {
  readonly where?: readonly Predicate[];
  readonly orderBy?: readonly SortKey[];
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly select?: readonly string[];
}

/**
 * `T` defaults to `unknown` so a row-agnostic consumer (the generated admin, the manifest
 * emitter) can name the shape without knowing the entity.
 *
 * The id parameters are `IdOf<T>`, not `string`: an entity that declared `uuid<PostId>()` is
 * addressed by a `PostId` and by nothing else. `IdOf<unknown>` and `IdOf<{ id: string }>` are
 * both `string`, so a row-agnostic consumer sees the signature it always saw.
 *
 * The whole-row writes take `RowWrite<T>` and the filtered ones `RowPatch<T>`, which are one
 * statement in two shapes: money's write type is wider than its row type, and every one of these
 * five entry points narrows it — `narrowRow` — before anything reads the row. Taking `T` here made
 * the documented `bigint` minor unit unspellable at the only call an app makes.
 */
export interface Repo<T = unknown> {
  findById(id: IdOf<T>, options?: FindByIdOptions): Promise<T | null>;
  /**
   * One page: `@ultimat3/core`'s `Page`, the framework's one page shape. Pass `nextCursor` back as
   * `cursor`; it is `null` exactly when `hasMore` is false — this was the last page.
   */
  findMany(args?: FindManyArgs): Promise<Page<T>>;
  insert(values: RowWrite<T>, options?: RepoOptions): Promise<T>;
  /**
   * Many rows, one statement — the bulk form a per-row `insert` loop is the N+1 of. Resolves with
   * the rows as stored, defaults included, in the order given; an empty batch writes nothing and
   * resolves with `[]`. Nothing here resolves a collision — `upsertAll` is the call that does.
   * Past Postgres's bind count the batch becomes several statements, so wrap it in
   * `withTransaction` when all-or-nothing matters.
   */
  insertAll(rows: readonly RowWrite<T>[], options?: RepoOptions): Promise<readonly T[]>;
  /**
   * `insertAll` that resolves a collision instead of failing on it. Resolves with the rows this
   * call actually wrote — under `onMatch: 'nothing'` a row already stored is skipped and absent,
   * which is what `returning *` says on the Postgres side.
   */
  upsertAll(rows: readonly RowWrite<T>[], args: UpsertArgs<T>): Promise<readonly T[]>;
  update(id: IdOf<T>, patch: RowUpdate<T>, options?: RepoOptions): Promise<T>;
  delete(id: IdOf<T>, options?: RepoOptions): Promise<void>;
  /**
   * Delete by filter, returning how many rows went. The only way to remove a row from an entity
   * with a composite primary key, where `delete(id)` cannot name one. Never `void`: a caller has
   * to be able to tell "nothing matched" from "it worked", and an empty filter is
   * `X_WRITE_UNFILTERED` rather than every row.
   */
  deleteWhere(filter: RowPatch<T>, options?: FilteredWriteOptions): Promise<number>;
  /**
   * Update by filter, returning how many rows were written. The `update(id, patch)` a composite
   * primary key cannot express — `participants.lastReadAt` is the reference case. Same two guards
   * as `deleteWhere`, plus `X_PATCH_EMPTY` for a patch that names no columns, and soft-deleted
   * rows are not reachable, exactly as they are not by `update(id, patch)`.
   */
  updateWhere(
    filter: RowPatch<T>,
    patch: RowUpdate<T>,
    options?: FilteredWriteOptions,
  ): Promise<number>;
  /**
   * `updateWhere` answering the rows it wrote, as stored: `update … where <filter> returning *`, so
   * no explicit lock. The call for "update if it is still open" that must learn which rows this
   * call (not a concurrent one) moved. Every guard `updateWhere` has applies unchanged, a match past
   * `MAX_ASSERTED_ROWS` is refused, including when concurrent changes increase the Postgres result
   * after its pre-write count. A filter matching nothing resolves `[]`.
   * Optional: the typed handle refuses the call, before any write, on a repository without it.
   */
  updateWhereReturning?(
    filter: RowPatch<T>,
    patch: RowUpdate<T>,
    options?: FilteredWriteOptions,
  ): Promise<readonly T[]>;
  /**
   * A different patch per row, by id, resolving with how many rows were written — the bulk form of a
   * loop of `update(id, patch)`. Every patch names the same columns. Optional: the typed handle
   * runs a `updateWhere` per row for a repository without it.
   */
  updateMany?(rows: readonly UpdateManyRow<T>[], options?: RepoOptions): Promise<number>;
  /**
   * `insertAll` answering a count: no `returning *`, nothing decoded. Optional: the typed handle
   * counts `insertAll`'s rows for a repository without it.
   */
  insertAllCount?(rows: readonly RowWrite<T>[], options?: RepoOptions): Promise<number>;
  /** `upsertAll` answering how many rows it wrote, as `insertAllCount` is to `insertAll`. */
  upsertAllCount?(rows: readonly RowWrite<T>[], args: UpsertArgs<T>): Promise<number>;
  /**
   * The bulk load: Postgres `COPY … FROM STDIN`, judged exactly as `insertAll` judges its rows.
   * Optional: `insertAllCount` (else `insertAll`) for a repository without it.
   */
  copyAll?(rows: readonly RowWrite<T>[], options?: RepoOptions): Promise<number>;
  count(args?: FindManyArgs): Promise<number>;
  /**
   * The grouped count: one statement, one entry per distinct value of `column`, over exactly the
   * rows `count(args)` counts — the aggregate a `count()` per row is the N+1 of. A value nothing
   * matched is absent rather than `0`: the caller knows which keys they asked about, and a map
   * that invents them cannot say which ones the table has never seen.
   *
   * `column` is a property name, spelled as `select` spells one — the typed form is
   * `ReadBuilder.countBy`, which knows the row. Ordered by count, biggest group first.
   */
  countBy(
    column: string,
    args?: FindManyArgs,
    /** `where`: counted with `count(*) filter (where …)` — a group none satisfy answers `0`. */
    options?: CountByOptions,
  ): Promise<ReadonlyMap<unknown, number>>;
  /**
   * One aggregate over exactly the rows `count(args)` counts. Row-agnostic here and typed on the
   * chain, the same seam `countBy` has: a column name is a runtime string at this contract.
   *
   * `null` for an empty set in every function, which is what SQL answers — a `0` would claim rows
   * were seen. A `sum` or an `avg` comes back as decimal TEXT and a money aggregate as a
   * `MoneyValue`; neither is ever a float.
   */
  aggregate(fn: AggregateFn, column: string, args?: FindManyArgs): Promise<unknown>;
  /**
   * Several measures over exactly the rows `count(args)` counts, each with its own optional
   * `filter (where …)`, in ONE statement; keyed by the caller's names. Optional: the typed handle
   * answers `X_AGGREGATE_UNSUPPORTED` for a repository without it.
   */
  aggregates?(
    measures: MeasureMap,
    args?: FindManyArgs,
  ): Promise<Readonly<Record<string, unknown>>>;
  /**
   * `aggregates`' measures once per group, in ONE statement: `group by` the columns of `spec.by`
   * and, with `spec.bucket`, a bucket of time. One object per group that holds rows, over exactly
   * the rows `count(args)` counts; past `MAX_GROUPS` groups refused, never truncated. Optional: the
   * typed handle answers `X_AGGREGATE_UNSUPPORTED` for a repository without it. With it, `aggregates`
   * too is handed `'countDistinct'`, which is no `MeasureFn`: a repository without it never is.
   */
  aggregateBy?(
    spec: AggregateBySpec,
    args?: FindManyArgs,
  ): Promise<readonly Readonly<Record<string, unknown>>[]>;
  /**
   * The newest `spec.perGroup` rows of each group, in ONE statement (`DISTINCT ON`, or `LATERAL`
   * over `spec.keys`). Optional: `latest-by.ts` folds paged `findMany` reads for a repository
   * without it — correct, never one statement.
   */
  latestBy?(spec: LatestBySpec, args?: FindManyArgs): Promise<readonly T[]>;
  /**
   * One point per time bucket that holds rows, over exactly the rows `count(args)` counts with an
   * instant in `spec.on` — truncated in `spec.timeZone` as Postgres' `date_trunc(unit, col, zone)`
   * truncates (`time-bucket.ts`), ascending, refused past `MAX_GROUPS` buckets. `value` is a count
   * (`number`) or a `sum` (decimal text, or a `MoneyValue`), never a float.
   *
   * Optional, like `lock`: a hand-written driver still compiles, and the typed handle answers
   * `X_ENTITY_SERIES_UNSUPPORTED` for one without it.
   */
  series?(spec: SeriesSpec, args?: FindManyArgs): Promise<readonly SeriesPoint[]>;
  /**
   * The planner's own row estimate for the table — not a count, and never filtered. `null` when
   * the table has never been analysed, which is a fact and not an estimate.
   */
  approximateCount(args?: FindManyArgs): Promise<number | null>;
  /**
   * The row, locked, for as long as `fn` runs: a read-modify-write that loses no update. A
   * transaction of its own, or a savepoint in an open one, where the lock lives to the root COMMIT.
   * The read is the read path's, so another tenant's id and a soft-deleted row are `X_NOT_FOUND`.
   * `fn` writes with `{ tx }`, the rule on every write.
   *
   * Optional, like `lockKey`: a hand-written driver still compiles, and the typed handle answers
   * `X_LOCK_UNSUPPORTED` for one without it.
   */
  lock?<R>(id: IdOf<T>, fn: (row: T, tx: Tx) => Promise<R> | R, options?: RepoOptions): Promise<R>;
  /**
   * `fn` alone among callers of this key, in this table and this tenant, for work no one row names.
   * On a tenant-scoped entity with no actor it is `X_TENANCY_UNSCOPED`, exactly as a read.
   */
  lockKey?<R>(key: string, fn: (tx: Tx) => Promise<R> | R, options?: RepoOptions): Promise<R>;
  /**
   * `lockKey` over several keys: every key held, for as long as `fn` runs, in ONE transaction —
   * acquired in sorted order so two callers naming the same keys in any order cannot deadlock.
   * Same hashing and tenancy as `lockKey`. Optional, like it: the typed handle answers
   * `X_LOCK_UNSUPPORTED` for a repository without it.
   */
  lockKeys?<R>(
    keys: readonly string[],
    fn: (tx: Tx) => Promise<R> | R,
    options?: RepoOptions,
  ): Promise<R>;
  /**
   * `lockKey`'s lock (same table, tenant and hashing) taken in the caller's OPEN transaction and
   * held to its root's end (or a rollback to a savepoint it was taken in), with no callback and
   * no savepoint of its own: one statement on Postgres. Outside a transaction it is `X_LOCK_HOLD_OUTSIDE_TX`. Optional, like `lockKey`.
   * `{ shared: true }` holds it beside other shared holders; a driver with no such lock takes the
   * key alone, which costs a wait and breaks no promise.
   */
  holdKey?(key: string, options?: HoldOptions): Promise<void>;
  /** `holdKey` over several keys, in `lockKeys`' sorted order, in one statement on Postgres. */
  holdKeys?(keys: readonly string[], options?: HoldOptions): Promise<void>;
}

/**
 * What `memoryRepo()` returns: a `Repo`, plus the one member a database-backed repository has no
 * business having. TEST SEAM — nothing on the framework's own request path calls `reset()`.
 */
export interface MemoryRepo<Row> extends Repo<Row> {
  /**
   * Drops every stored row, in place. In place is the whole point: `database()` resolves each
   * table's repository once, so a test harness that replaced the driver's repositories would be
   * emptying objects the app under test no longer reads.
   */
  reset(): void;
}

export interface Transactor {
  run<R>(work: (tx: Tx) => Promise<R>): Promise<R>;
}
