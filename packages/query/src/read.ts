/**
 * The one read path: parse input, evaluate policy, build the source, execute it.
 * The declaration lives in this module's private store, so `sql` is unreachable
 * from anywhere else — HTTP, MCP, live, pagination and `.as()` hand `sourceFor` a
 * payload, and none of them can become a second read path or a second authz path.
 */

import type { Ctx } from '@ultimat3/core';
import {
  actorOf,
  anonymousActor,
  assert,
  ctxOf,
  failureCaptureActive,
  instrument,
  logger,
  REDACTED,
  recordFailureInput,
  runWithContext,
  subscribed,
  tryUseContext,
  useContext,
  withChildContext,
  withFailureCapture,
  withSpan,
} from '@ultimat3/core';
import { withStatementTimeout } from '@ultimat3/db';
import { statusFor } from '@ultimat3/http';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { maskSensitive } from '@ultimat3/schema';
import type { ReadAudit, ReadTrace } from './audit-gate';
import { audited, auditedBuild, readAuditFor } from './audit-gate';
import type { Asker, Through } from './cache';
import { askerOf, cacheKeyFor, readFresh, readHeld, readOnce } from './cache';
import { readThroughLeased } from './cache-lease';
import { judgedRead, judgedSql } from './declared-errors';
import { QueryForeignError, QueryUnregisteredError } from './errors';
import { assertLiveBounded } from './live-bounds';
import { guardQueryBeforeInput, guardQueryReadsRow } from './policy-gate';
import { warnRowRuleUnasked } from './policy-warnings';
import type { AnyQuery, AnyQueryDef, Query, QueryOptions, SourceOptions } from './query';
import { spendReadLimit } from './rate-limit-gate';
import { readUnkept } from './row-tally';
import type { RowsOverride } from './rows-override';
import { rowsOverrideOf, setRowsOverride } from './rows-override';
import type { RowRule } from './scope-compose';
import { composeScope, ruleCheckOf } from './scope-compose';
import type { SqlSource } from './source';
import { boundTo, from } from './source';
import { parsedOrNothing, parseQueryInput } from './validate';

/**
 * Private on purpose. `@ultimat3/query` exports no way to read this back, which is
 * what makes "the only way to reach `sql` is `sourceFor`" structural rather than a
 * rule someone has to remember.
 */
const DECLARATIONS = new WeakMap<object, AnyQueryDef>();

/** Called once per built query, by `query()` and by every rename it produces. */
export function stashDef(target: object, def: AnyQueryDef): void {
  DECLARATIONS.set(target, def);
}

/** True only for objects this package built — `isQuery` leans on it. */
export function hasDef(target: object): boolean {
  return DECLARATIONS.has(target);
}

/** Internal read of the declaration. Never re-exported from `src/index.ts`. */
export function defOf(target: AnyQuery): AnyQueryDef {
  const def = DECLARATIONS.get(target);
  if (def === undefined) throw new QueryForeignError(target.name);
  return def;
}

/**
 * Canned rows where `target`'s `sql()` is, on every read surface — the actor half, the declared
 * limit, the parse and the policy still run first. `undefined` restores. On
 * `@ultimat3/query/adapter` only: `@ultimat3/testing`'s `stub()` is its caller.
 */
export function overrideRows(target: AnyQuery, rows: RowsOverride | undefined): void {
  setRowsOverride(defOf(target), rows);
}

/** Projections need a stable name; an unregistered query has none yet. */
export function queryName(target: AnyQuery): string {
  if (target.name.length === 0) throw new QueryUnregisteredError();
  return target.name;
}

/** Validate, authorize, then read — the same three steps on every surface. */
export function runQuery<TInput extends StandardSchemaV1, TRow extends object>(
  target: Query<TInput, TRow, boolean>,
  raw: unknown,
  options?: QueryOptions,
): Promise<readonly TRow[]>;
/**
 * The same read from a schema-erased handle. The route projection maps `listQueries()`,
 * which knows only `AnyQuery` — an overload rather than a second function, so what is
 * gone is the row TYPE and never the parse, the policy or the memo.
 */
export function runQuery(
  target: AnyQuery,
  raw: unknown,
  options?: QueryOptions,
): Promise<readonly object[]>;
export function runQuery(
  target: AnyQuery,
  raw: unknown,
  options: QueryOptions = {},
): Promise<readonly object[]> {
  // A 5xx keeps a replayable bundle when `failureCapture` is on (`x repro`); off, it reads bare.
  return asActor(options, (ctx) =>
    withFailureCapture('query', queryName(target), statusFor, () => {
      const audit = auditFor(target, ctx, options);
      return audit === null
        ? readRows(target, raw, ctx, options, null)
        : audited(audit, () => readRows(target, raw, ctx, options, audit.trace));
    }),
  );
}

/**
 * Validated, authorized `SqlSource` without executing it. `live`, `paginate`,
 * `explain` and the MCP tool all build on this, so none of them re-implement the
 * front half and none of them can skip the policy while doing it.
 */
export async function sourceFor(
  target: AnyQuery,
  raw: unknown,
  options: SourceOptions = {},
): Promise<SqlSource<object>> {
  return (await builtFor(target, raw, options)).source;
}

/**
 * `sourceFor` keeping the input `admit` parsed — `toLiveQuery` hashes THAT, so a key the schema
 * strips cannot mint a second live identity. Internal: never re-exported from `src/index.ts`.
 */
export function builtFor(
  target: AnyQuery,
  raw: unknown,
  options: SourceOptions = {},
): Promise<{ readonly source: SqlSource<object>; readonly input: unknown }> {
  return asActor(options, async (ctx) => {
    const audit = auditFor(target, ctx, options);
    // A source handed out is executed by its caller — `@ultimat3/mcp`'s served tool among them —
    // so an audited read records per `execute()`, and a build that refuses records here.
    // Whoever its policy decided about, it executes as that one: the context it is run in may be
    // another's by then. A build that decided about nobody is run in its reader's (`live.ts`).
    const bind = options.actor !== undefined || options.unenforced === undefined ? ctx : undefined;
    if (audit === null) return boundTo(bind, await buildSource(target, raw, ctx, options, null));
    let input: unknown;
    const source = await auditedBuild(audit, async () => {
      const built = await buildSource(target, raw, ctx, options, audit.trace);
      input = built.input;
      return built.source;
    });
    return boundTo(bind, { source, input });
  });
}

/**
 * One whole call over a built source, for a projection inside this package whose call is more
 * than one `execute()` — `paginate`, which may answer a spent limit without executing at all. The
 * record covers the build and `use` together, so the call is recorded exactly once either way.
 */
export function readCall<T>(
  target: AnyQuery,
  raw: unknown,
  options: SourceOptions,
  use: (source: SqlSource<object>) => Promise<T>,
): Promise<T> {
  return asActor(options, async (ctx) => {
    const audit = auditFor(target, ctx, options);
    const read = async (trace: ReadTrace | null): Promise<T> =>
      use((await buildSource(target, raw, ctx, options, trace)).source);
    return audit === null ? read(null) : audited(audit, () => read(audit.trace));
  });
}

/** Resolved before the parse, so an audited read with no sink refuses while it has read nothing. */
function auditFor(target: AnyQuery, ctx: Ctx, options: SourceOptions): ReadAudit | null {
  return readAuditFor(
    defOf(target).audit,
    options.unenforced,
    queryName(target),
    ctx,
    options.surface ?? 'server',
  );
}

/**
 * Impersonation, in one place: keep the surrounding context whole — services,
 * clock, locale, trace — and swap only the actor. Policy models "nobody" as null;
 * core models it as the anonymous actor. Omitting `actor` touches no context at all.
 */
function asActor<T>(options: QueryOptions, run: (ctx: Ctx) => Promise<T>): Promise<T> {
  if (options.actor === undefined) {
    // INSTALLED, never only handed over — the same fix `@ultimat3/action`'s `invoke` carries, for
    // the same reason: `@ultimat3/entity`'s tenant guard derives from `tryUseContext()`, so a read
    // built under an explicit `ctx` evaluated its policy against that actor and its row tenancy
    // against nobody. Absent a `ctx` this reinstalls the ambient one, which changes nothing.
    const ctx = options.ctx ?? useContext();
    return runWithContext(ctx, () => run(ctx));
  }
  const patch = { actor: options.actor ?? anonymousActor() };
  const inChild = (): Promise<T> => run(useContext());
  const base = options.ctx ?? tryUseContext();
  return base === undefined
    ? runWithContext(ctxOf(patch), inChild)
    : runWithContext(base, () => withChildContext(patch, inChild));
}

/**
 * The span covers the WHOLE read, not just `execute()`. Wrapping the execution alone left the
 * input parse, the policy evaluation and `sql()`'s own construction outside every span, so a read
 * whose cost was in building the source reported milliseconds while its parent HTTP span reported
 * seconds — a gap with no name, which reads as framework overhead and gets hand-instrumented.
 *
 * Attributes are bounded: surface, actor KIND, booleans, and a row count. Never the input, never
 * an actor id — a read is keyed per tenant and per cursor, and either would be unbounded.
 */
function readRows(
  target: AnyQuery,
  raw: unknown,
  ctx: Ctx,
  options: SourceOptions,
  trace: ReadTrace | null,
): Promise<readonly object[]> {
  const name = queryName(target);
  return withSpan(`query.${name}`, async (span) => {
    span.setAttributes({
      'ultimate.primitive': 'query',
      'ultimate.query': name,
      'ultimate.surface': options.surface ?? 'server',
      'ultimate.actor.kind': ctx.actor.kind,
      'ultimate.live': target.isLive,
      'ultimate.fresh': options.fresh === true,
      // Whether this read goes through the tier at all. Every read is memoized; only a `cache:`
      // read is filled — and which of the two a slow read took is the first thing to ask.
      'ultimate.cached': defOf(target).cache !== undefined,
    });
    const startedAt = performance.now();
    let rows: readonly object[];
    try {
      rows = await readUnkept(() => readRowsIn(target, raw, ctx, options, trace));
    } catch (error) {
      // A refused or failed read is still a read; the bus hears it sampled or not.
      if (subscribed('query.read')) {
        instrument('query.read', { query: name, durationMs: performance.now() - startedAt, error });
      }
      throw error;
    }
    if (subscribed('query.read')) {
      instrument('query.read', { query: name, durationMs: performance.now() - startedAt });
    }
    span.setAttribute('ultimate.rows', rows.length);
    return rows;
  });
}

async function readRowsIn(
  target: AnyQuery,
  raw: unknown,
  ctx: Ctx,
  options: SourceOptions,
  trace: ReadTrace | null,
): Promise<readonly object[]> {
  const def = defOf(target);
  const name = queryName(target);
  // Canned rows are never stored — not in the tier, not in the request memo (a `fresh` read
  // publishes into it): an entry filled from a stub would outlive its undo.
  // Nor are rows no rule was asked about, which are nobody's under a key that names the actor; and
  // they are not taken from there, where the rule has left some out.
  const stored = rowsOverrideOf(def) === undefined && options.unenforced === undefined;
  const input = await admitInput(target, raw, ctx, options, trace);
  // Synchronous from the rule to the key, so all of it is about one moment, and called again for a read
  // that waited for one its actor moved under: past the limiter, the parse and the audit record.
  return await readHeld(() => {
    let asker: Asker | undefined;
    // Whether THIS call executed, for the audit record: a refused one did not and is no replay; a memo
    // or tier hit never calls `run`, and its record says so (`replayed: true`).
    const replayed = (is: boolean): void => {
      if (trace !== null) trace.replayed = is;
    };
    replayed(false);
    const source = built(target, input, ctx, options, () => asker?.look());
    replayed(true);
    // Rows a rule was asked about — a scoped or a live read's — are the actor's, whatever
    // `cache.scope` says: keyed per actor, and apart from what a version before 33.4 filed there,
    // where no rule was asked.
    const asked = ruleCheckOf(source) !== null;
    if (stored) asker = askerOf(ctx, asked ? 'actor' : (def.cache?.scope ?? 'actor'));
    // Looked right before `from()`'s own function starts: a tier was asked since the key was made.
    const execute = () => {
      asker?.look();
      return source.execute();
    };
    // `timeoutMs` runs the source inside its own bounded read transaction — on the primary, since a
    // transaction is pinned there. Inside `judgedRead`, so a fired bound is judged like any refusal.
    const bound = def.timeoutMs;
    const run = async (): Promise<readonly object[]> => {
      replayed(false);
      return await judgedRead(target, name, () =>
        bound === undefined ? execute() : withStatementTimeout(bound, execute),
      );
    };
    // Canned rows, or nothing can name this actor's facts, nor say that they are what they were a read ago.
    if (asker === undefined) return { run };
    const { authority } = asker;
    // The authority is part of the key on EVERY read, cached or not, because there is one key
    // function and a second one beside it is what this package's own rule forbids: keyed on the name,
    // the input and the tags alone, the process-wide tier handed one org's rows to the next org that
    // asked for them. `actor` when the declaration named no scope, always.
    // The PARSED input, never `raw`: a key the schema strips (`?junk=N`) would otherwise be a new
    // entry and a database read per value, each evicting a hot one (`read-cache-key.test.ts`).
    const tags = def.cache?.tags ?? [];
    const key = cacheKeyFor(name, input, tags, asked ? `asked:${authority}` : authority);
    const through: Through = (read) => {
      // `fresh` is the caller saying no cache may answer this one — the memo included, a memo being
      // a cache whose lifetime is the request. It still *publishes* into the memo: this read is the
      // newest answer the request has, so the next plain read of the key joins it rather than the
      // entry a write earlier in the request already moved past.
      if (options.fresh === true) return readFresh(ctx, key, read);
      // `cache:` buys the tier, never the memo: a read asked twice in one request is one execution
      // whether or not its author opted into caching.
      // A declared `cache:` with no `ttlMs` gets one anyway. Tags are the primary eviction, but a
      // read whose tags never fire would otherwise hold one entry per distinct input for the life of
      // the process — a paginated feed over 10k tenants is 10k immortal entries.
      return def.cache === undefined
        ? readOnce(ctx, key, read)
        : readThroughLeased(ctx, key, def, read, tags);
    };
    return { run, kept: { asker, through } };
  });
}

/** The source, and the admitted input: what a caller files rows under is what the policy decided about. */
async function buildSource(
  target: AnyQuery,
  raw: unknown,
  ctx: Ctx,
  options: SourceOptions,
  trace: ReadTrace | null,
): Promise<{ readonly source: SqlSource<object>; readonly input: unknown }> {
  const input = await admitInput(target, raw, ctx, options, trace);
  return { source: built(target, input, ctx, options), input };
}

/** All after the parse, in one synchronous step: the rule, then the source under its scope. */
const built = (
  target: AnyQuery,
  input: unknown,
  ctx: Ctx,
  options: SourceOptions,
  asking?: () => void,
): SqlSource<object> => {
  const readsRow = decide(target, input, ctx, options);
  return sourceOver(target, input, ctx, options, { readsRow, asking });
};

/** `sql()` — or the canned rows — over an input `admit` already let through. */
function sourceOver(
  target: AnyQuery,
  input: unknown,
  ctx: Ctx,
  options: SourceOptions,
  how: Omit<RowRule, 'live'>,
): SqlSource<object> {
  const canned = rowsOverrideOf(defOf(target));
  if (canned !== undefined) {
    const rows = canned;
    return from(queryName(target), () =>
      typeof rows === 'function' ? rows({ input, ctx }) : rows,
    );
  }
  // `sql` and the source's `execute` are where `errors:` judges a throw (`declared-errors.ts`).
  const built = judgedSql(target, queryName(target), () => defOf(target).sql(input, ctx));
  // A `live: true` read declares a limit, refused on every surface (`live-bounds.ts`).
  assertLiveBounded(queryName(target), target, built);
  // A `scoped()` policy narrows the read before a page is cut, and a live read's row rule is asked
  // about every row on this surface as on the socket (`scope-compose.ts`) — never on an unenforced
  // build, which has no admitted subject to decide about.
  const subject = { actor: actorOf(ctx), input, ctx, query: queryName(target) };
  const surface = options.surface ?? 'server';
  const rule = { ...how, live: target.isLive };
  const source =
    options.unenforced === undefined
      ? composeScope(built, defOf(target).policy, subject, surface, rule)
      : built;
  // A live window is served in the order its patches are placed in. The matcher breaks a tie on
  // the declared keys with `id` (`totalOrder`) and so does the keyset re-read a reconnect resumes
  // with, so an initial window served in the declared keys alone puts tied rows where neither of
  // them would: the client renders one order and the next read answers another. A source that
  // cannot say (`total` absent) already serves one order it can be resumed in.
  return options.surface === 'live' && source.total !== undefined ? source.total() : source;
}

/**
 * One whole call for a read that is ANSWERED by something other than `sql` — a download's file,
 * or the URL minted for it. The same front half every surface shares (actor, audit, the declared
 * limit, the parse, the policy), so a download is not a second read path: only what is done with
 * the admitted input differs. `options.unenforced` is honoured exactly as `sourceFor` honours it.
 */
export function admittedCall<T>(
  target: AnyQuery,
  raw: unknown,
  options: SourceOptions,
  use: (input: unknown, ctx: Ctx) => Promise<T>,
): Promise<T> {
  return asActor(options, async (ctx) => {
    const audit = auditFor(target, ctx, options);
    const admitted = async (trace: ReadTrace | null): Promise<unknown> => {
      const input = await admitInput(target, raw, ctx, options, trace);
      decide(target, input, ctx, options);
      return input;
    };
    if (audit === null) return use(await admitted(null), ctx);
    return audited(audit, async () => use(await admitted(audit.trace), ctx));
  });
}

/** All that waits before `sql()`: the actor half, the declared limit, the parse. The parsed input. */
async function admitInput(
  target: AnyQuery,
  raw: unknown,
  ctx: Ctx,
  options: SourceOptions,
  trace: ReadTrace | null,
): Promise<unknown> {
  const def = defOf(target);
  const name = queryName(target);
  const unenforced = options.unenforced;
  // The actor half of the policy first, exactly as `invoke` does it: a reader refused whatever
  // they send learns nothing about this read's input schema from an `X_INPUT_INVALID`.
  if (unenforced === undefined) {
    try {
      guardQueryBeforeInput(
        def.policy,
        { actor: actorOf(ctx), ctx, query: name },
        options.surface ?? 'server',
      );
    } catch (denial) {
      // The record still names what was attempted, as an action's does: the denial is already
      // decided, so parsing now tells the CALLER nothing, and an unparseable payload is no input.
      if (trace !== null) {
        trace.input = maskSensitive(def.input, await parsedOrNothing(def.input, raw), REDACTED);
      }
      throw denial;
    }
  }
  // The ONE place a read's declared `rateLimit:` is spent for every surface it runs on — the
  // route, a paged read, the MCP tool. After the actor half (a refused reader learns that, not a
  // 429), before the parse and `sql()`, which are the work being limited. An unenforced build has
  // no caller to charge: the shared live window spends per subscriber (`spendQueryLimit`).
  if (unenforced === undefined) {
    await spendReadLimit(name, def.rateLimit, {
      actor: ctx.actor,
      surface: options.surface ?? 'server',
      clientAddress: options.clientAddress,
      onRateLimit: options.onRateLimit,
      nowMs: ctx.now().getTime(),
    });
  }
  const input = await parseQueryInput(def.input, raw, name);
  if (failureCaptureActive()) recordFailureInput(maskSensitive(def.input, input, REDACTED));
  // The audit record's copy, masked by THIS read's own schema — never a key table (`action`'s rule).
  if (trace !== null) trace.input = maskSensitive(def.input, input, REDACTED);
  return input;
}

/** The policy over the parsed input, at once: whether its rule read a row it was not given. */
function decide(target: AnyQuery, input: unknown, ctx: Ctx, options: SourceOptions): boolean {
  const { policy } = defOf(target);
  const name = queryName(target);
  const { unenforced } = options;
  if (unenforced !== undefined) {
    // The reason IS the mechanism, exactly as it is for `crossTenant`: a blank one leaves the
    // escape with no argument, and the next reader cannot tell a considered skip from a forgotten
    // policy. Refused before the source is built, so nothing is read on a blank justification.
    assert(
      unenforced.trim() !== '',
      `query "${name}" was built with a blank unenforced reason, so the policy it skips carries no argument`,
      `pass why this read needs no subject: sourceFor(target, input, { unenforced: 'explain returns no rows' })`,
    );
    // The audit half. `debug`, because the two shipped callers are dev tooling and a sync node's
    // once-per-query-id window — never a per-request path — and core's logger costs one level
    // comparison when nothing is listening.
    logger.debug('query.policy.unenforced', { query: name, reason: unenforced });
    return false;
  }
  const subject = { actor: actorOf(ctx), input, ctx, query: name };
  const readsRow = guardQueryReadsRow(policy, subject, options.surface ?? 'server');
  // A download has no rows: a scope on it is applied to nothing, whatever its rule reads.
  const scopeless = target.download === true && policy.scope !== undefined;
  if (readsRow || scopeless) warnRowRuleUnasked(target, policy);
  return readsRow;
}
