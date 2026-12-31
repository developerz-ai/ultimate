/**
 * What `live: true` actually produces: the descriptor @ultimat3/realtime subscribes to.
 *
 * It carries the SQL shape (for the matcher), the dependency set (which entities/tags a change feed
 * must touch to matter), the policy (re-run per subscriber, never once for a channel) and a cursor
 * for cheap reconnects — and it runs that read (`execute`), so the shared window and the matcher
 * over it come from one build of one `(query, input)` rather than two that agree by luck.
 */
import { tagKeys } from '@ultimat3/cache';
import type { Ctx } from '@ultimat3/core';
import { appVersion } from '@ultimat3/core';
import { withPrimaryReads, withReplicaReads } from '@ultimat3/db';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { assertLiveOrderCollation } from './live-collation';
import { warnLiveTextRange } from './live-range';
import type { Patch } from './matcher';
import { assertMatchable } from './matcher';
import type { QueryPolicy, QuerySubject } from './policy-gate';
import { guardQuery } from './policy-gate';
import type { AnyQuery, Query } from './query';
import { queryHash } from './query';
import type { QueryLimitCaller } from './rate-limit-gate';
import { spendReadLimit } from './rate-limit-gate';
import { builtFor, queryName } from './read';
import { assertLiveScope, readRelation } from './scope-compose';
import { assertNoSealedKey } from './sealed-shape';
import type { QueryShape, SeekKey } from './shape';
import { seekKeyOf } from './shape';
import { assertSubscribed } from './subscribes';

/**
 * Reconnect state. Deliberately tiny — an id, a sort key and a version — because
 * the reconnect path is this framework's biggest identified risk.
 *
 * Tradeoff: a cursor is not a snapshot. Resuming re-runs the *bounded* query
 * (`limit` rows from the sort key onward) instead of replaying a change log, so
 * the server keeps no per-subscriber history and reconnect costs one indexed
 * keyset read. The price: changes to rows the client holds but that sort *before*
 * the cursor cannot be detected from the cursor alone, so any epoch change —
 * new build, policy change, schema change — forces a full refetch rather than a
 * resume. We buy bounded server memory with an occasional full page fetch.
 */
export interface LiveCursor {
  /** Build/policy generation. A mismatch means refetch, never resume. */
  readonly epoch: string;
  readonly queryHash: string;
  /** Monotonic per subscription; bumps once per applied patch batch. */
  readonly version: number;
  /** Sort-key values of the last row the client holds, plus its id tiebreak. */
  readonly seek: SeekKey | null;
  readonly rows: number;
}

export type ResumeMode = 'resume' | 'refetch';

export interface ResumePlan {
  readonly mode: ResumeMode;
  readonly reason: string;
  /** Present when `mode === 'resume'`: where the bounded re-read starts. */
  readonly seek: SeekKey | null;
}

export interface LiveQuery {
  readonly name: string;
  readonly queryHash: string;
  readonly shape: QueryShape;
  /** Entities and cache tags this read depends on — the change-feed filter. */
  readonly reads: readonly string[];
  readonly policy: QueryPolicy;
  readonly sqlText: string;
  readonly limit: number | null;
  /**
   * The read this descriptor describes, run. It is the *same* source the shape, the reads and the
   * SQL text were taken from, which is the point: a subscriber's window and the matcher that
   * patches it have to come from one build of one `(query, input)`. A caller that wanted rows and
   * called `sourceFor` itself would be a second build — twice the parse, twice the `sql()`, and
   * two descriptions of one read that are only equal by luck.
   *
   * It executes on every call rather than memoising: a client joining an existing subscription
   * must see the rows as they are now, not the window someone else opened. On the primary, whatever
   * its `sql` asks for: a window is read because of a change, and a standby may not have it yet.
   */
  execute(): Promise<readonly object[]>;
  /** Per-subscriber authorization. Called on subscribe *and* on every fanout. */
  authorize(subject: QuerySubject): Promise<void>;
  initialCursor(rows: readonly object[]): LiveCursor;
  /** `tail` is the last row of the window after the patches applied, if any. */
  advance(cursor: LiveCursor, patches: readonly Patch<object>[], tail?: object): LiveCursor;
  resume(cursor: LiveCursor): ResumePlan;
}

export interface ToLiveOptions {
  readonly ctx?: Ctx;
  /** Overrides the process epoch. Tests pin it; the server derives it from the build. */
  readonly epoch?: string;
  /**
   * `false` builds the descriptor with **no subject at all** — the shape, the SQL text and the
   * matcher, and nothing that decided about an actor. Only a sync node passes it, and only for
   * the window it shares across every subscriber of one `(query, input)`: a descriptor built
   * under the first subscriber's authority and then cached by query id is the first subscriber's
   * entitlements becoming everyone's. `authorize` below is still the subscribe-time decision and
   * still runs per subscriber, so this removes no check — it removes a *shared* one.
   */
  readonly enforce?: boolean;
}

/**
 * Why a shared window builds with no policy evaluation. Spelled once, here, so the reason a sync
 * node gives `sourceFor` cannot drift from the one `ToLiveOptions.enforce` documents.
 */
const SHARED_WINDOW_REASON =
  'the shared subject-less window has no subscriber to decide about; authorize() runs per subscriber';

/**
 * A live SUBSCRIBE's spend of the read's declared `rateLimit:` — the bucket the HTTP route, a paged
 * read and the MCP tool spend. Its own export because the subscribe is realtime's: the sync node
 * builds one shared window per `(query, input)` with no subscriber (`enforce: false`, which spends
 * nothing) and calls this once per subscriber, beside `authorize`. Never on a re-authorization:
 * the subscription it already holds was paid for.
 */
export function spendQueryLimit(
  target: AnyQuery,
  caller: Omit<QueryLimitCaller, 'surface'>,
): Promise<void> {
  return spendReadLimit(queryName(target), target.rateLimit, { ...caller, surface: 'live' });
}

/**
 * What a cursor of `LiveQuery.resume()` was minted under: `APP_VERSION` alone, `'dev'` where none is
 * set, as in an image that names only its `BUILD_ID`. The sync node reads no epoch: whether a page that
 * reconnects is read anew is decided by how far back its window goes (`@ultimat3/realtime`, `cursor.ts`).
 */
export function liveEpoch(): string {
  return appVersion();
}

export async function toLiveQuery<TInput extends StandardSchemaV1, TRow extends object>(
  target: Query<TInput, TRow, boolean>,
  input: unknown,
  options: ToLiveOptions = {},
): Promise<LiveQuery> {
  const name = queryName(target);
  // `builtFor`, not `sourceFor`: the hash below is the PARSED input's, so a key the schema strips
  // (`{ q, junk }`) is the same live identity and cursor scope as `{ q }` (`read-cache-key.test.ts`).
  const { source, input: parsed } = await builtFor(target, input, {
    ...(options.ctx === undefined ? {} : { ctx: options.ctx }),
    // The boolean stays this layer's spelling because it has exactly ONE reason, stated on
    // `ToLiveOptions.enforce` above; `sourceFor` takes that reason as a string so every skipped
    // policy in the framework is greppable with its justification attached.
    ...(options.enforce === false ? { unenforced: SHARED_WINDOW_REASON } : {}),
    surface: 'live',
  });
  const shape = source.shape();
  // Fail at subscribe time, not on the first change event nobody can patch.
  assertMatchable(name, shape);
  // The same moment and the same reason, one declaration further out: a `subscribes:` the read has
  // outgrown means `x db gen` granted REPLICA IDENTITY FULL somewhere else, so every UPDATE on this
  // relation arrives without its old row and no patch is computable from it.
  assertSubscribed(name, target.subscribes, shape.entity);
  // And once more for the same moment: a window keyed on a sealed column is read and never patched.
  assertNoSealedKey(name, shape);
  // And a window ordered by text, which the matcher orders by code point and Postgres by collation.
  assertLiveOrderCollation(name, shape);
  // The same two orders behind a `gt` on text: told, where the order key is refused.
  warnLiveTextRange(name, shape.entity, shape.filters);

  const epoch = options.epoch ?? liveEpoch();
  const hash = queryHash(name, parsed);
  const reads = [...new Set([shape.entity, ...tagKeys(target.cache?.tags ?? [])])].sort();
  // The query's own policy object, not a copy: the same authz a direct read runs.
  const policy = target.policy;
  const relation = readRelation(shape.entity);

  return {
    name,
    queryHash: hash,
    shape,
    reads,
    policy,
    sqlText: source.toSQL().sql,
    limit: shape.limit,
    // A scope of its own, already closed to the standby: one the `sql` opens inside joins it.
    execute: () => withReplicaReads(() => withPrimaryReads(() => source.execute())),
    authorize: async (subject) => {
      guardQuery(policy, subject, 'live');
      assertLiveScope(policy, subject, relation);
    },
    initialCursor: (rows) => ({
      epoch,
      queryHash: hash,
      version: 0,
      seek: seekOf(rows[rows.length - 1], shape),
      rows: rows.length,
    }),
    advance: (cursor, patches, tail) => advanceCursor(cursor, patches, shape, tail),
    resume: (cursor) => planResume(cursor, epoch, hash),
  };
}

/** Cursor arithmetic kept pure so the sync node can replay it deterministically. */
export function advanceCursor(
  cursor: LiveCursor,
  patches: readonly Patch<object>[],
  shape: QueryShape,
  tail?: object,
): LiveCursor {
  let rows = cursor.rows;
  for (const patch of patches) {
    if (patch.kind === 'add') rows += 1;
    if (patch.kind === 'remove') rows = Math.max(0, rows - 1);
  }
  const seek = tail === undefined ? cursor.seek : seekOf(tail, shape);
  return { ...cursor, version: cursor.version + 1, rows, seek };
}

export function planResume(cursor: LiveCursor, epoch: string, hash: string): ResumePlan {
  if (cursor.epoch !== epoch) {
    return { mode: 'refetch', reason: 'epoch changed (new build, policy or schema)', seek: null };
  }
  if (cursor.queryHash !== hash) {
    return { mode: 'refetch', reason: 'query arguments changed', seek: null };
  }
  if (cursor.seek === null) {
    return { mode: 'refetch', reason: 'no sort key held', seek: null };
  }
  return { mode: 'resume', reason: 'bounded keyset re-read', seek: cursor.seek };
}

/** The sort-key values of a row under the query's ordering, id as the tiebreak. */
export function seekOf(row: object | undefined, shape: QueryShape): SeekKey | null {
  return row === undefined ? null : seekKeyOf(row, shape);
}
