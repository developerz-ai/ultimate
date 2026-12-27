// The one bridge from a declared `query({ live: true })` to something `LiveQueryRegistry` can
// register. It exists so the per-subscriber rule holds for real declarations and not only for the
// definitions a test writes by hand: without it `policy-gate.ts` — this package's single authz
// seam — has no caller at all, and a live `subscribe` frame answers "no live query registered".
//
// The split it enforces is the whole point. Everything keyed by query id is subject-less: the
// source, the shape, the matcher, the row window. Everything that decides about an actor —
// `authorize` at subscribe, `visible` per row per delivery — is keyed by subscriber and evaluated
// every time. Collapsing the second onto the first is privilege escalation with a cache hit rate.

import type { Ctx } from '@ultimat3/core';
import {
  anonymousActor,
  finiteOption,
  runWithContext,
  serviceActor,
  withChildContext,
} from '@ultimat3/core';
import {
  type AnyQuery,
  commitReader,
  parsedQueryInput,
  QueryInputInvalidError,
  queryHash,
  queryName,
  readRelation,
  spendQueryLimit,
  traceLiveRead,
} from '@ultimat3/query';
import { LiveRowUnidentifiedError } from './errors';
import { isRow, type JsonValue, type LiveRow } from './json';
import type { LiveQueryDefinition, SnapshotArgs, SnapshotResult } from './live-contract';
import { liveRecords } from './live-record-type';
import { type IncrementalMatcher, matcherFor } from './matcher-bridge';
import { authorizeWithPolicy, type GateWindow, talliedRowGate } from './policy-gate';

export interface LiveDefinitionOptions {
  /**
   * The node's own context — never a subscriber's. It supplies services, clock and locale to the
   * shared read; it supplies no authority, because that read is built with the query's policy
   * switched off and every row leaving it is gated per subscriber. The read itself runs in a CHILD
   * of it that carries the window's tenant and nothing else of any subscriber's (`readFor`).
   */
  readonly ctx: Ctx;
  /**
   * Where the shared window sits in the change stream, asked at snapshot time — the node's newest
   * received change (`registry.lastLsn`). Omitted, or answering `''` before the first change, the
   * snapshot claims no position and the retained ring is floored by its first patch instead: a
   * cursor minted before that patch re-snapshots, one that received it resumes as a delta.
   */
  readonly lsn?: () => string;
  /** Pins the reconnect epoch in tests; the server derives it from the build. */
  readonly epoch?: string;
  /**
   * How many distinct inputs keep a compiled source. The map is keyed by an argument the client
   * chooses, so it is bounded: an eviction costs one rebuild, and a live entry holds its own
   * matcher, so nothing in flight notices.
   */
  readonly maxWindows?: number;
}

/**
 * A resolved `(query, input)` pair: everything the matcher and the window need, and nothing that
 * knows who is subscribing. One per query id, shared by every subscriber of it.
 */
interface SharedWindow {
  readonly matcher: IncrementalMatcher;
  /** What a subscriber's scope is asked over: the relation, and where a read of it was cut. */
  readonly gate: GateWindow;
  /** The compiled shape's root entity — the client's identity scope for every row of this read. */
  readonly rowEntity: string;
  /** Its projection's record key; `null` for a plain table keyed by `id`. */
  readonly rowKey: ((row: LiveRow) => string) | null;
  read(tenant: string | null): Promise<readonly LiveRow[]>;
}

/**
 * A matcher for an input nothing has resolved yet. It refuses to decide rather than reporting "no
 * change": a subscriber told nothing happened diverges silently, and `refill` is the one answer
 * the registry already knows how to handle — mark desynced, re-snapshot.
 */
const UNRESOLVED: IncrementalMatcher = {
  entities: [],
  match: () => ({ patches: [], refill: true }),
};

/** Who a shared read runs as: the node, in one org. Never a subscriber — a window has many. */
const LIVE_READER_ID = 'live-window';

/**
 * Run one shared read FOR a tenant: inside the node's context, as a service actor that carries the
 * window's org and no subscriber's identity, roles or grants. `@ultimat3/entity`'s tenant guard
 * derives from the ambient context, so this is what makes a repo that leaves the tenant to the
 * acting actor read on a sync node exactly as it reads over HTTP — and what refuses a read that
 * names another org (`X_TENANCY_ACTOR_MISMATCH`), which with NO context was simply answered.
 *
 * `tenant === null` runs under the node's own actor, which has no org: a tenant-scoped read is
 * then `X_TENANCY_ACTOR_ORG_REQUIRED`, the verdict the same anonymous read gets over HTTP.
 *
 * EVERY read runs in a fresh child context, the tenant-less one included. The node's `ctx` lives
 * as long as the process, and per-request state is keyed off the context object (`@ultimat3/cache`'s
 * request memo is a `WeakMap` on it): run straight in it, every tenant-less read memoised into one
 * store that never died — stale answers served to every later read, and a heap that only grew.
 *
 * `signal` is that context's: a read given up is cancelled where the database runs it.
 */
function readFor<T>(
  ctx: Ctx,
  { tenant, signal }: Pick<SnapshotArgs, 'tenant' | 'signal'>,
  read: () => Promise<T>,
): Promise<T> {
  const actor = tenant === null ? undefined : serviceActor({ id: LIVE_READER_ID, orgId: tenant });
  return runWithContext(ctx, () => withChildContext({ actor, signal }, read));
}

/**
 * Registrable definition for one declared query. `register` takes it by name, so what comes back
 * is input-independent: the per-input half is resolved by `prepare`, which the registry awaits
 * before it builds an entry — and only after that subscriber's own `authorize` allowed it.
 */
export function liveQueryDefinition(
  target: AnyQuery,
  options: LiveDefinitionOptions,
): LiveQueryDefinition {
  const name = queryName(target);
  // Keyed by query id, and holding no subscriber's decision — that is what makes it shareable.
  const windows = new Map<string, SharedWindow>();
  const maxWindows = finiteOption('live()', 'maxWindows', options.maxWindows ?? 256);
  // Input as sent → the input as parsed and its query id. Bounded like `windows`, for the same reason:
  // its key is client-chosen. An eviction costs one parse.
  const inputs = new Map<string, ParsedInput>();

  const parsedOf = async (sent: string, input: JsonValue): Promise<ParsedInput> => {
    const known = inputs.get(sent);
    if (known !== undefined) return known;
    // The query's own capped parse (`MAX_ISSUES`), never the schema called raw: this is client
    // input, and the read path's bound on what one refusal costs holds here too.
    const value = await parsedQueryInput(target, input);
    const parsed = { value, id: queryHash(name, value) };
    inputs.set(sent, parsed);
    evictOldest(inputs, maxWindows);
    return parsed;
  };
  const queryId = async (input: JsonValue): Promise<string> => {
    const sent = queryHash(name, input);
    try {
      return (await parsedOf(sent, input)).id;
    } catch (error) {
      // A refused input keeps the id of what was sent and is not remembered: `target.live` raises
      // the query's own `X_INPUT_INVALID` for it, exactly as before.
      if (error instanceof QueryInputInvalidError) return sent;
      throw error;
    }
  };
  /** Synchronous, for a caller that did not take `prepare`'s answer: may miss after an eviction. */
  const seatedFor = (input: JsonValue): SharedWindow | undefined => {
    const sent = queryHash(name, input);
    return windows.get(inputs.get(sent)?.id ?? sent);
  };

  const resolve = async (input: JsonValue): Promise<SharedWindow> => {
    const qid = await queryId(input);
    const seated = windows.get(qid);
    if (seated !== undefined) return seated;
    const live = await target.live(input, {
      ctx: options.ctx,
      // No subject: see `ToLiveOptions.enforce`. `authorize` below is the subscribe-time
      // decision, and it runs once per subscriber rather than once per query id.
      enforce: false,
      ...(options.epoch === undefined ? {} : { epoch: options.epoch }),
    });
    // One build, and the window reads through it. `live.execute()` runs the source the shape and
    // the dependency set above were taken from, so the rows a subscriber is served and the matcher
    // that patches them describe the same `(query, input)` by construction. Asking `sourceFor` for
    // a second subject-less copy — which is what this did — paid for the parse and the `sql()`
    // twice per query id and left two descriptions of one read that agreed only by luck.
    const records = liveRecords(live.shape.entity);
    const relation = readRelation(live.shape.entity);
    const cuts = new Map<string | null, number>();
    const built: SharedWindow = {
      matcher: matcherFor(live),
      gate: {
        relation,
        cutAt: (tenant) => cuts.get(tenant),
      },
      // `assertMatchable` already refused a shape without one. The shape names the TABLE (what a
      // `ChangeEvent` carries); the client store keys records by ENTITY name, so the snapshot tells
      // it the record type, and every frame carries the key the entity's projection renders.
      rowEntity: records.type,
      rowKey: records.key,
      read: async (tenant) => {
        const rows = await live.execute();
        cuts.delete(tenant);
        if (live.limit !== null && rows.length >= live.limit) cuts.set(tenant, live.limit);
        evictOldest(cuts, maxWindows);
        return rowsOf(name, rows);
      },
    };
    windows.set(qid, built);
    evictOldest(windows, maxWindows);
    return built;
  };

  // The rows of one window are judged in a run, so the last answer is nearly always the next one: a
  // window is keyed by a hash of its input, and this is asked per subscriber per row. The window itself
  // is looked up each time: one forgotten meanwhile was compiled again, and it is the new one that is read.
  const parse = lastOne(async (input) => (await parsedOf(queryHash(name, input), input)).value);
  const idOf = lastOne(queryId);
  const window = (input: JsonValue): GateWindow | Promise<GateWindow> => {
    const id = idOf(input);
    const seated = typeof id === 'string' ? windows.get(id) : undefined;
    return seated?.gate ?? resolve(input).then(({ gate }) => gate);
  };
  const visible = talliedRowGate<object>(target.policy, {
    query: name,
    ctx: options.ctx,
    parse,
    window,
  });

  return {
    name,
    // The dependency set is only known once an input has produced a shape, so the registry reads
    // it off the resolved matcher. This is the value for a definition asked before `prepare` ran,
    // and it matches nothing rather than guessing an entity.
    entities: [],
    commits: commitReader,
    queryId,
    prepare: async (input) => {
      const { matcher, rowEntity, rowKey } = await resolve(input);
      return { matcher, rowEntity, rowKey };
    },
    snapshot: async ({ input, tenant, traceparent, phase, signal }): Promise<SnapshotResult> => {
      const window = await resolve(input);
      // The position is taken BEFORE the rows: the rows are then at least that new, so the claim
      // is true. Taken after, a commit landing mid-read was claimed and missing — and every change
      // up to it is dropped downstream as already folded.
      // `''` when the node holds no position — no `lsn` option, or no change received yet. Never
      // a made-up one: a position the node never held becomes a ring floor every foreign cursor
      // is "inside", and the client that resumed there kept rows this node never patched.
      const lsn = options.lsn?.() ?? '';
      // In a span joined to the subscriber's trace: the snapshot a subscribe asked for is its
      // child, a re-run a change forced links to it (`traceLiveRead`). Inside the tenant's child
      // context, so the span is the read's and nothing else's.
      const rows = await readFor(options.ctx, { tenant, signal }, () =>
        traceLiveRead(name, phase ?? 'snapshot', traceparent, () => window.read(tenant)),
      );
      return { rows, lsn };
    },
    matcher: (input) => seatedFor(input)?.matcher ?? UNRESOLVED,
    // Read off the same resolved window as the matcher, so the scope the client keys rows under and
    // the entity the matcher patches them from can never be two different names.
    rowEntity: (input) => seatedFor(input)?.rowEntity ?? null,
    rowKey: (input) => seatedFor(input)?.rowKey ?? null,
    // The two per-subscriber gates, both through the package's one authz seam. Neither result is
    // memoised anywhere: `authorize` runs on every subscribe, `visible` on every row of every
    // delivery, and there is no key here an actor could share with another actor.
    authorize: authorizeWithPolicy(target.policy, {
      query: name,
      ctx: options.ctx,
      parse,
      window,
    }),
    // The read's own `rateLimit:` bucket, per subscriber — the one HTTP and MCP spend. A socket
    // with no actor is the anonymous reader, keyed by its address as an unauthenticated HTTP read is.
    spend: ({ actor, clientAddress, nowMs }) =>
      spendQueryLimit(target, { actor: actor ?? anonymousActor(), clientAddress, nowMs }),
    visible: (args) => visible({ ...args, row: asRead.get(args.row) ?? args.row }),
  };
}

/** One input, parsed: what its rule reads, and the id its window is kept under. */
interface ParsedInput {
  readonly value: unknown;
  readonly id: string;
}

/** `ask`, and its last answer again for as long as the same input is asked about. */
function lastOne<T>(ask: (input: JsonValue) => Promise<T>): (input: JsonValue) => T | Promise<T> {
  let last: { readonly input: JsonValue; readonly answer: T } | undefined;
  return (input) => {
    if (last !== undefined && last.input === input) return last.answer;
    return ask(input).then((answer) => {
      last = { input, answer };
      return answer;
    });
  };
}

/** Insertion-ordered, so the oldest compiled input is the one that goes. */
function evictOldest(windows: Map<string | null, unknown>, max: number): void {
  while (windows.size > max) {
    const oldest = windows.keys().next();
    if (oldest.done === true) return;
    windows.delete(oldest.value);
  }
}

/** The row a read returned, of one whose `id` had to become text: the rule is asked about that one. */
const asRead = new WeakMap<LiveRow, object>();

/**
 * Rows crossing the wire are addressed by a TEXT `id` — patches, cursors and the local store all
 * key on it. A safe-integer id is stringified, the one normalisation the change feed applies to the
 * same row (`pg-replication.ts`'s `toRow`), so a snapshot row and its later patch name one identity.
 * Anything else is refused here rather than delivered as a row nobody can patch.
 */
function rowsOf(query: string, rows: readonly object[]): readonly LiveRow[] {
  const out: LiveRow[] = [];
  for (const row of rows) {
    const id: unknown = (row as { id?: unknown }).id;
    const named =
      typeof id === 'number' && Number.isSafeInteger(id) ? { ...row, id: String(id) } : row;
    if (!isRow(named)) {
      throw new LiveRowUnidentifiedError({
        query,
        keys: Object.keys(row),
        ...(id === undefined || id === null ? {} : { idType: typeof id }),
      });
    }
    if (named !== row) asRead.set(named, row);
    out.push(named);
  }
  return out;
}
