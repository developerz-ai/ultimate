// What a live query IS: the contract a definition satisfies and the subscription one socket holds.
// Split from `live-query.ts` because four modules need the shape and none of them needs the
// registry that runs it — and because one file runs one job.
//
// The id is NOT here, and no longer anywhere in this package: a `qid` is `@ultimat3/query`'s
// `queryHash(name, input)`, imported across the declared `realtime -> query` edge. `qidOf` was the
// same two lines over this package's own copy of the canonical form, and the two had already
// diverged on an `undefined`-valued key — while `planResume` compares a cursor's `queryHash` and
// `liveQueryDefinition` keys the shared window by the qid, so a divergence is every resume
// decision and every window lookup keyed differently.

import type { Actor } from '@ultimat3/core';
import type { commitReader, LiveReadPhase } from '@ultimat3/query';
import type { LiveCursor } from './cursor';
import type { JsonValue, LiveRow } from './json';
import type { IncrementalMatcher } from './matcher-bridge';
import type { SyncSocket } from './socket';

/** One input's resolved, subject-less half — what `prepare` hands the entry it is about to build. */
export interface PreparedWindow {
  readonly matcher: IncrementalMatcher;
  readonly rowEntity: string | null;
  readonly rowKey: ((row: LiveRow) => string) | null;
}

export interface SnapshotResult<R extends LiveRow = LiveRow> {
  readonly rows: readonly R[];
  readonly lsn: string;
}

/**
 * One shared read's arguments. `traceparent` is the value a subscriber put on its `subscribe`
 * frame — raw, so an invalid one is ignored where it is parsed (`@ultimat3/query`'s
 * `traceLiveRead`), never refused. `phase` says why the read runs: a subscribe asked for it, or a
 * change made the window re-read. Both optional: a definition that traces nothing ignores them.
 * `signal` aborts when the read's deadline is over and nobody waits for its rows any more.
 */
export interface SnapshotArgs {
  readonly input: JsonValue;
  readonly tenant: string | null;
  readonly traceparent?: string | null | undefined;
  readonly phase?: LiveReadPhase | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface LiveQueryDefinition<R extends LiveRow = LiveRow> {
  readonly name: string;
  /** Dependency set for the pre-filter: required by this type; `@ultimat3/query` refuses an empty `subscribes:`. */
  readonly entities: readonly string[];
  /** Read set. Lets the pre-filter skip updates that touch no column this query reads. */
  readonly columns?: readonly string[];
  /**
   * Bounded read (`orderBy` + `limit`; no limit is `X_QUERY_LIVE_UNBOUNDED`, refused where
   * `@ultimat3/query` builds the source — `live-bounds.ts`), unfiltered by policy — and read
   * FOR `tenant`: the org of the subscribers this window serves, `null` for subscribers that carry
   * none. A window is keyed by it (`live-tenant.ts`), so one read is never two orgs' rows.
   */
  snapshot(args: SnapshotArgs): Promise<SnapshotResult<R>>;
  /** Subscribe-time gate. Throws to deny — the same `policy` used by HTTP, jobs, and MCP. */
  authorize?(args: { actor: Actor | null; input: JsonValue }): void | Promise<void>;
  /**
   * The read's declared `rateLimit:`, spent once per SUBSCRIBE, after `authorize` allowed it —
   * the same bucket HTTP, a paged read and the MCP tool spend. Per subscriber because the shared
   * window builds with no subject and spends nothing; never on a re-authorization, because the
   * subscription it re-decides was already paid for. Throws `X_RATE_LIMITED` to refuse.
   */
  spend?(caller: LiveSpender): Promise<void>;
  /** Row-level gate, evaluated per subscriber. The only row filter in the pipeline. */
  visible(args: { actor: Actor | null; row: R; input: JsonValue }): boolean | Promise<boolean>;
  /** Built once per `qid`, since a qid pins both the query and its input. */
  matcher(input: JsonValue): IncrementalMatcher;
  /**
   * The entity every row of this result set belongs to, resolved per input exactly as `matcher`
   * is. It is the client's identity scope, and it can only come from here: a browser cannot
   * compile the shape a `sql` produces. `null` means "not stated", and the client then keeps the
   * rows private to that one subscription rather than guessing.
   */
  rowEntity?(input: JsonValue): string | null;
  /**
   * The record key each row travels under, resolved with `rowEntity`: the entity's own projection.
   * `null` (or absent) is a plain table, whose rows are keyed by `id`.
   */
  rowKey?(input: JsonValue): ((row: LiveRow) => string) | null;
  /**
   * Resolve whatever this input needs before an entry is built. `matcher` is synchronous by
   * design — a change event must not await anything — so a definition that has to compile a
   * source or a shape does it here, after `authorize` allowed this subscriber and before the
   * shared window exists.
   *
   * What it resolved comes BACK, and the entry is built from that: looked up again by input, a
   * bounded cache another subscribe evicted in between answered nothing, and the entry was born
   * reading no table. `undefined` = resolve through `matcher` / `rowEntity` / `rowKey`.
   */
  prepare?(input: JsonValue): Promise<PreparedWindow | undefined>;
  /**
   * The query id this input names: `queryHash(name, parsed)` over the input the read PARSED, so
   * a key the schema strips opens no second window. Asked after `authorize`, before `prepare`.
   * Absent, the registry keys the window by the input as sent.
   */
  queryId?(input: JsonValue): Promise<string>;
  /**
   * How to ask which commits a `snapshot` begun now would hold, for a definition that reads the
   * database its changes come from: the registry holds a change until then (`commit-door.ts`).
   * Absent, a change is taken to be readable as it arrives.
   */
  readonly commits?: typeof commitReader;
}

/** Who a live subscribe is charged to: the socket's actor, else its address, on the node's clock. */
export interface LiveSpender {
  readonly actor: Actor | null;
  readonly clientAddress: string | null;
  readonly nowMs: number;
}

export interface LiveSubscription {
  readonly sid: string;
  readonly qid: string;
  readonly socket: SyncSocket;
  readonly input: JsonValue;
  readonly definition: LiveQueryDefinition;
  cursor: LiveCursor;
  /** The actor `authorize` last answered for. Absent, or not the one on the socket: sent nothing. */
  admitted?: Actor | null;
}
