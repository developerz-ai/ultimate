/**
 * The read path: a per-request memo (`readOnce` — same query twice in one render costs one
 * execution, whether the second read follows the first or races it) and, for a query that
 * declares `cache:`, the fill through `@ultimat3/cache`'s registered tiers (`readThrough`). Every
 * read gets the memo; the ladder is the half a query opts into.
 */

import type { CacheStack, CacheTag, CacheTier, MemoFlights } from '@ultimat3/cache';
import { cacheStack, memoFlights, registeredTiers, tagKeys } from '@ultimat3/cache';
import type { Actor, Clock, Ctx } from '@ultimat3/core';
import { assertNever, fingerprint, parentContext, tryUseContext } from '@ultimat3/core';
import { transactionLive, transactionRevision, withPrimaryReads } from '@ultimat3/db';
import { memoryJournal } from '@ultimat3/entity';
import { forgetPreloaded, memoryTxOpen } from '@ultimat3/entity/internal/memory-tx';

/**
 * A `cache:` block with no `ttlMs`. Tag invalidation is the primary eviction, so this is the
 * backstop for the read whose tags never fire — one number, the same 60s `@ultimat3/cache`'s
 * LRU tier defaults to.
 */
export const DEFAULT_READ_CACHE_TTL_MS = 60_000;

/**
 * Request-scoped memo: `@ultimat3/cache`'s per-ctx memo store, under its `MEMO_MAX_BYTES` bound —
 * never a second store. Keyed by ctx identity so it dies with the request; bounded because a job's
 * ctx is the whole attempt, and an unbounded memo held every page a backfill read until it ended.
 *
 * An entry is the read *in flight*, not its value: unsettled it is the answer a caller is
 * already waiting for, settled it is the answer. That is what makes two concurrent identical
 * reads one round trip — and it is why no sentinel is needed for a legitimately `undefined`
 * value, which a value-keyed memo cannot tell apart from a miss. A promise is never `undefined`.
 * An evicted entry is one more read of the source, never a wrong answer.
 */
export function requestMemo(ctx: Ctx): MemoFlights {
  // A name per era, so what the request read before a transaction it read in is not found after it.
  const era = eraOf(ctx);
  return memoFlights(ctx, era === 0 ? 'query' : `query:${String(era)}`);
}

/** The transactions a request read in: how many are over, and how to ask that of the others. */
interface ReadIn {
  over: number;
  readonly open: Map<object, () => boolean>;
}

const readIn = new WeakMap<Ctx, ReadIn>();

/** The context the request began with: a read made `.as()` another actor is still this request's. */
function requestOf(ctx: Ctx): Ctx {
  let first = ctx;
  for (let at = parentContext(ctx); at !== undefined; at = parentContext(at)) first = at;
  return first;
}

/**
 * How many transactions this request READ in are over. Each one moves the request on: it was shown
 * rows as of then, so nothing it kept from before may answer it again.
 *
 * Asked of the transaction, never told by its `onCommit`: a COMMIT whose answer was lost runs no
 * hook, and the read that comes next is the one that finds out. One the request only WROTE in does
 * not count. The repository opens one of its own around many single writes, and a loop of those would
 * read what it checks against once per turn; `fresh: true` reads past a write, as it does outside.
 */
function eraOf(ctx: Ctx): number {
  const seen = readIn.get(requestOf(ctx));
  if (seen === undefined) return 0;
  for (const [transaction, isOver] of seen.open) {
    if (!isOver()) continue;
    seen.open.delete(transaction);
    seen.over += 1;
  }
  dropPreloaded(seen.over);
  return seen.over;
}

/** The era each context's preloaded rows were last dropped at. */
const droppedAt = new WeakMap<Ctx, number>();

/**
 * `entity` keeps those per context, and learns of an ended transaction from its own calls: raw SQL
 * inside made none. Asked in every context that reads, not only in the one that found the end: a
 * read made `.as()` another actor may be first, and the request's own rows are still from before.
 */
function dropPreloaded(era: number): void {
  const ambient = tryUseContext();
  if (ambient === undefined || (droppedAt.get(ambient) ?? 0) >= era) return;
  droppedAt.set(ambient, era);
  forgetPreloaded();
}

function noteReadIn(ctx: Ctx, transaction: object, isOver: () => boolean): void {
  const request = requestOf(ctx);
  const seen = readIn.get(request) ?? { over: 0, open: new Map() };
  readIn.set(request, seen);
  if (seen.open.has(transaction)) return;
  // Those that are over leave here too: a job that reads only inside asks nothing outside.
  eraOf(ctx);
  seen.open.set(transaction, isOver);
}

/**
 * Who a cached answer may be handed back to. Declared as `cache: { scope }`.
 *
 * `actor` is the default, and the default is the mechanism (axiom 3): a read that says nothing
 * gets the NARROWEST key, which is always correct. Widening is a written statement about what the
 * rows are — `tenant` says "every member of this org gets the same rows", `global` says "everyone
 * does" — and a wrong one is visible in the declaration rather than in a support ticket.
 */
export type QueryCacheScope = 'actor' | 'tenant' | 'global';

/**
 * "This actor is inside no org", in all three spellings it arrives in. The parameter is widened
 * past core's `Actor.orgId` (`string | undefined`) because `orgId` is a value off the wire, not a
 * value this process minted: an app's own adapter, a decoded session row or a JSON payload can put
 * a `null` here, and it used to miss the `undefined`/`''` test below — which handed every org-less
 * caller the single shared key `["org",null]` and served each one the rows of whoever asked first.
 * `actorAuthority` already wrote `?? null` for the same reason.
 *
 * `@ultimat3/policy`'s `PolicyActorFields` is NOT the justification, though it reads like one:
 * `Actor = CoreActor & PolicyActorFields`, and that intersection collapses its
 * `string | null | undefined` back to core's `string | undefined`, so the widening is inert at the
 * type level. Its `testActor` mints `orgId: null` through the one cast left in that file, which is
 * why `cache-authority.test.ts` can exercise this branch at all — a test producer, not a proof
 * that the declared type permits one.
 */
const orgless = (orgId: string | null | undefined): boolean =>
  orgId === undefined || orgId === null || orgId === '';

/**
 * The authority a read was answered under, as a key component.
 *
 * `sql(input, ctx)` is handed the context, and `@ultimat3/entity` derives every tenant predicate
 * from `ctx.actor.orgId` rather than from the input — so the name, the input and the tags do not
 * identify a read's answer, and a tier keyed on those three served one org's rows to the next org
 * that asked. Folding the authority in is what `@ultimat3/entity`'s `scopeKey` does for a batched
 * point read, for exactly this reason.
 *
 * JSON, never a joined string: an actor id is app data and may carry the separator, and a value
 * that can spell a boundary can spell someone else's.
 */
export function readAuthority(actor: Actor, scope: QueryCacheScope): string {
  switch (scope) {
    case 'global':
      return '*';
    case 'tenant':
      // An actor inside no org is not a shared tenant. Nothing here can prove two org-less callers
      // see the same rows, so the key narrows to the actor rather than widening to everyone —
      // declining instead of guessing, which is the only safe direction for a sharing key.
      //
      return orgless(actor.orgId) ? actorAuthority(actor) : JSON.stringify(['org', actor.orgId]);
    case 'actor':
      return actorAuthority(actor);
    default:
      // A fourth scope is a compile error here, not a value that silently keys as `undefined`.
      return assertNever(scope);
  }
}

/**
 * The actor AND its grant set. One id is not one grant set — a role revoked inside a `ttlMs`, or a
 * shared dev identity holding two role sets — and `sql(input, ctx)` may read `ctx.actor.roles`, so
 * keying on the id alone served the narrower grant the wider grant's rows. Sorted copies: a set,
 * so two orderings of one grant are one entry.
 */
const actorAuthority = (actor: Actor): string =>
  JSON.stringify([
    actor.kind,
    actor.id,
    actor.orgId ?? null,
    grantSet(actor.roles),
    grantSet(actor.scopes),
    grantSet(actor.permissions),
    actor.onBehalfOf === undefined ? null : [actor.onBehalfOf.actorKind, actor.onBehalfOf.actorId],
  ]);

const grantSet = (values: readonly string[]): readonly string[] => [...new Set(values)].sort();

/**
 * Deterministic: same query + same input + same tags + same authority => same key.
 *
 * `authority` is REQUIRED and positional rather than optional, because an optional one is one a
 * call site can forget — and a forgotten one is the cross-tenant read this argument exists to
 * make impossible. `readAuthority` is the only thing that produces it.
 */
export function cacheKeyFor(
  name: string,
  input: unknown,
  tags: readonly CacheTag[],
  authority: string,
): string {
  return `query:${name}:${authority}:${fingerprint(input)}:${tagKeys(tags).join(',')}`;
}

/** Where one read is kept, and where it is read from. */
interface Place {
  readonly memo: MemoFlights | undefined;
  readonly key: string;
  readonly inside: boolean;
}

/**
 * Inside a transaction a read is kept under that stretch of it (`transactionRevision`): its rows may
 * be rolled back, so nothing after it may be answered by them, and a read made before a write or a
 * lock in it is not the answer after. The memory transaction, which an app's unit tests open where
 * production opens a real one, counts no writes, and a read there costs no statement: no memo.
 */
function placeOf(ctx: Ctx, key: string): Place {
  const live = transactionLive();
  if (live !== undefined) {
    noteReadIn(ctx, live, () => !live.value);
    return {
      memo: memoFlights(ctx, 'query'),
      key: `${key}\u0000tx:${String(transactionRevision())}`,
      inside: true,
    };
  }
  const memory = memoryJournal();
  if (memory !== undefined && memoryTxOpen(memory)) {
    noteReadIn(ctx, memory, () => !memoryTxOpen(memory));
    return { memo: undefined, key, inside: true };
  }
  return { memo: requestMemo(ctx), key, inside: false };
}

/**
 * `run`, for a request a transaction has moved on: on the primary. After a read-only transaction
 * the scope has not written, and a replica may be behind the rows that transaction showed.
 */
const current = <T>(ctx: Ctx, run: () => Promise<T>): Promise<T> =>
  eraOf(ctx) === 0 ? run() : withPrimaryReads(run);

/**
 * One execution per key per request: the first caller runs it, every caller after joins it. Inside a
 * transaction, per stretch of it with no write between, and once more when it is over (`eraOf`).
 *
 * This is the layer a query gets whether or not it declares `cache:` — an uncached read asked
 * once per row of a list is the N+1 the memo exists to collapse.
 */
export async function readOnce<T>(ctx: Ctx, key: string, run: () => Promise<T>): Promise<T> {
  const place = placeOf(ctx, key);
  const joined = place.memo?.get(place.key);
  // Already answered or already being answered: the second reader waits on the first read
  // rather than starting a competing one. Awaiting a settled promise costs a microtask.
  if (joined !== undefined) return (await joined) as T;
  return publish(ctx, place, run);
}

/**
 * Runs no matter what the memo holds, and then *becomes* what it holds — what `fresh: true` asks
 * for.
 *
 * Joining is the half `fresh` refuses; publishing is not. A fresh read that left the earlier entry
 * in place would read past a write for its own caller and hand the next plain read of that key in
 * the same request the answer this one just proved stale — so the guarantee would end at the one
 * call that asked for it.
 */
export async function readFresh<T>(ctx: Ctx, key: string, run: () => Promise<T>): Promise<T> {
  // `async`, so a `run` that throws synchronously rejects like every other failed read.
  return await publish(ctx, placeOf(ctx, key), run);
}

/**
 * The read in flight: published before its first await. A rejection is not an answer, so the store
 * drops it and a later read in the same request retries — only ours: a fresh read may have
 * replaced this entry already, and evicting that one would discard a live answer (`holdValue`).
 */
function publish<T>(ctx: Ctx, { memo, key, inside }: Place, run: () => Promise<T>): Promise<T> {
  // Published before the first await, so a reader arriving in the same tick finds this read.
  const flight = inside ? run() : current(ctx, run);
  memo?.publish(key, flight);
  return flight;
}

/**
 * One stack per (registry, clock) — never one per read.
 *
 * `cacheStack` owns a single-flight map, so a stack built per call joins nothing and the
 * cross-request stampede guard would be a no-op. Keyed on the clock because the stack's expiry
 * decision and the tiers' own have to agree: a tier registered with a frozen clock under a stack
 * reading the wall clock calls every entry expired, which is the shape that made the old read
 * tier undrivable by a test.
 */
const stacks = new WeakMap<Clock, { tiers: readonly CacheTier[]; stack: CacheStack }>();

const sameTiers = (a: readonly CacheTier[], b: readonly CacheTier[]): boolean =>
  a.length === b.length && a.every((tier, index) => tier === b[index]);

function stackFor(clock: Clock): CacheStack {
  const tiers = registeredTiers();
  const held = stacks.get(clock);
  // Rebuilt whenever the registry changes — a boot that registers the shared tier after the first
  // read, and `resetTiers()` between suites. Compared element-wise by identity: a tier object is
  // registered once and never mutated, so two equal lists are the same ladder.
  if (held !== undefined && sameTiers(held.tiers, tiers)) return held.stack;
  const stack = cacheStack(tiers, { clock });
  stacks.set(clock, { tiers, stack });
  return stack;
}

/**
 * Memo first, then the tier ladder, then the source — what a query with `cache:` reads through.
 *
 * `tags` is what the written entry is dropped by; an entry stored without them is reachable
 * only by its key and can therefore only expire.
 *
 * Inside an open transaction there is no ladder: the source answers, on the transaction's own
 * connection. What it reads is uncommitted, so a tier would serve it to everyone and keep it past a
 * rollback; and what a tier holds is from before the transaction's own writes. Nor is there one for
 * the request once that transaction is over: a tier may hold the row from before it until the bust
 * lands, and for the whole `ttlMs` when nothing busts it.
 */
export function readThrough<T>(
  ctx: Ctx,
  key: string,
  ttlMs: number | null,
  run: () => Promise<T>,
  tags: readonly CacheTag[] = [],
  negativeTtlMs: number | null = null,
): Promise<T> {
  return readOnce(ctx, key, () =>
    placeOf(ctx, key).inside || eraOf(ctx) > 0
      ? run()
      : fill(ctx.clock, key, { ttlMs, negativeTtlMs }, tags, run),
  );
}

/** The two leases a filled entry may take: a value's, and a `null`'s when it differs. */
interface Leases {
  readonly ttlMs: number | null;
  readonly negativeTtlMs: number | null;
}

/**
 * The read itself, through the tiers `@ultimat3/cache` has registered and no store of this
 * package's own. Runs once per key per request; the rest join it at the memo above.
 *
 * Everything this used to do by hand — the fence sampled before the load, `bestEffort` around
 * every tier call, the expiry — is `cacheStack`'s, which is the point: there was one read
 * cache too many, and the one that lived here was in no registry, so `invalidateTags` could not
 * reach it. A relative `ttlMs` and never an absolute expiry: the tier's own clock decides when
 * the entry dies, so a tier registered with a frozen clock is drivable end to end.
 *
 * A tagged entry promises to be current until its tag is busted, so it is read off the primary: a
 * standby that has not replayed the write behind the bust would refill it with the old row. One
 * with no tag promises its `ttlMs` and nothing else, and stays on the replica.
 */
function fill<T>(
  clock: Clock,
  key: string,
  { ttlMs, negativeTtlMs }: Leases,
  tags: readonly CacheTag[],
  run: () => Promise<T>,
): Promise<T> {
  // `null` is "the caller named none", never "never": every tier refuses a non-positive `ttlMs`
  // and none has an immortal entry to offer, so omitting it falls to the tier's own default.
  // `negativeTtlMs` is the stack's to apply (`ttlOptionsFor`): it alone knows the load was a null.
  const load = tags.length === 0 ? run : () => withPrimaryReads(run);
  return stackFor(clock).read(key, load, {
    ...(ttlMs === null ? {} : { ttlMs }),
    ...(negativeTtlMs === null ? {} : { negativeTtlMs }),
    tags,
  });
}
