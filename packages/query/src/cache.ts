/**
 * The read path: a per-request memo (`readOnce` — same query twice in one render costs one
 * execution, whether the second read follows the first or races it) and, for a query that
 * declares `cache:`, the tiers under it (`readThrough`, over `cache-fill.ts`). Every read gets the
 * memo; the ladder is the half a query opts into.
 */

import type { CacheTag, MemoFlights } from '@ultimat3/cache';
import { memoFlights, tagKeys } from '@ultimat3/cache';
import type { Actor, Ctx } from '@ultimat3/core';
import {
  actorAuthority,
  assertNever,
  fingerprint,
  InternalError,
  parentContext,
  tryUseContext,
} from '@ultimat3/core';
import { transactionLive, transactionRevision, withPrimaryReads } from '@ultimat3/db';
import { memoryJournal } from '@ultimat3/entity';
import {
  answered,
  forgetPreloaded,
  type Moment,
  madeHere,
  mayFill,
  memoryTxOpen,
} from '@ultimat3/entity/internal/memory-tx';
import { fill } from './cache-fill';
import { QueryScopeUncomposableError } from './errors';
import { keepable, readUnkept } from './row-tally';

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
 *
 * Where nothing can say what this actor's rows depend on, an authority nothing else has, the next call
 * included: an entry under it is never found again.
 */
export function readAuthority(actor: Actor, scope: QueryCacheScope): string {
  return sharedAuthority(actor, scope) ?? crypto.randomUUID();
}

/**
 * `readAuthority`, or `undefined` when no key can say what this actor's rows depend on
 * (`actorAuthority`: a fact that cannot be rendered): no tier keeps such a read, nor does the request.
 *
 * `actor` is the actor AND its grant set AND its facts, because `sql(input, ctx)` may read all of
 * them: one id is not one grant set, nor one set of facts, for the length of a `ttlMs`.
 */
export function sharedAuthority(actor: Actor, scope: QueryCacheScope): string | undefined {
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
 * Asked later, `true` is a proof that `actorAuthority` still answers for this actor what it answers now,
 * where it names them at all; `false` says nothing, and the caller asks for the key. A key over 1,000 ids
 * is some fifty times the work of comparing them.
 *
 * It vouches for frozen facts that hold primitives and `Set`s of primitives, and compares each `Set` item
 * by item: one of the same size may hold another friend. For anything else it never says `true`.
 */
export const unmovedSince = (actor: Actor): (() => boolean) => {
  const sets: { readonly set: ReadonlySet<unknown>; readonly items: readonly unknown[] }[] = [];
  // Each field of the actor, then each fact: a value, never a getter, that nobody can put another for.
  const fixed = (held: object, isFixed: (value: unknown) => boolean): boolean =>
    Object.isFrozen(held) &&
    Object.values(Object.getOwnPropertyDescriptors(held)).every(
      (own) => 'value' in own && isFixed(own.value),
    );
  const known = fixed(actor.facts ?? {}, (value) => {
    if (isPrimitive(value)) return true;
    if (!isPlainSet(value) || !Object.isExtensible(value)) return false;
    const items = [...value];
    sets.push({ set: value, items });
    return items.every(isPrimitive);
  });
  if (!known || !fixed(actor, Object.isFrozen)) return () => false;
  return () =>
    sets.every(({ set, items }) => {
      if (set.size !== items.length || !isPlainSet(set) || !Object.isExtensible(set)) return false;
      let at = 0;
      for (const item of set) if (!Object.is(item, items[at++])) return false;
      return true;
    });
};

const isPrimitive = (value: unknown): boolean =>
  value === null || (typeof value !== 'object' && typeof value !== 'function');

/** A `Set` as `renderObject` takes one: of no subclass, with nothing of its own beside its items. */
const isPlainSet = (value: unknown): value is ReadonlySet<unknown> =>
  value instanceof Set &&
  Object.getPrototypeOf(value) === Set.prototype &&
  Reflect.ownKeys(value).length === 0;

/** Whose key one read is filed under, and whether it was theirs wherever the read looked at them. */
export interface Asker {
  readonly authority: string;
  /**
   * Called in the synchronous step that reads the facts next, so nobody moves them in between. One look
   * that finds another key is enough: changed back by the end, the facts were still read.
   */
  readonly look: () => void;
  readonly moved: () => boolean;
}

/**
 * Made before the rule is asked and the source is built, and asked again after it: a scope that changes
 * the facts it has just read is no answer for either set. None where there is no key.
 */
export function askerOf(ctx: Ctx, scope: QueryCacheScope): Asker | undefined {
  const { actor } = ctx;
  const authority = sharedAuthority(actor, scope);
  if (authority === undefined) return undefined;
  // The other scopes name an org or nobody, which is no work to write again.
  const unmoved = scope === 'actor' ? unmovedSince(actor) : () => false;
  const same = (who: Actor): boolean =>
    (who === actor && unmoved()) || sharedAuthority(who, scope) === authority;
  let moved = false;
  return {
    authority,
    look: () => {
      moved ||= !same(actor);
    },
    moved: () => moved,
  };
}

/**
 * `make`, and again where the actor's facts moved as it was made: a scope that takes a friend away may
 * have listed them first. Refused after `MAX_MOVED`: it may have listed one more it took away.
 */
export function settled<T>(ctx: Ctx, name: string, make: () => T): T {
  for (let passed = 0; ; passed += 1) {
    const asker = askerOf(ctx, 'actor');
    const made = make();
    asker?.look();
    if (asker?.moved() !== true) return made;
    if (passed === MAX_MOVED) throw new QueryScopeUncomposableError(name, 'unsettled');
  }
}

/** Carries an answer past every store: whoever it was read for was another at some look. */
class MovedAnswer extends InternalError {
  constructor() {
    super({
      cause: 'the actor was another while this was read, so its answer is not kept',
      fix: 'readHeld(ctx, admitted)   // the stores are asked through it: it reads again',
    });
  }
}

type Run = () => Promise<readonly object[]>;

/** The stores, asked for one read: `run` where none of them has it. */
export type Through = (run: Run) => Promise<readonly object[]>;

/** One read, admitted and built, and the stores to ask for it: none where nothing may keep it. */
export interface HeldRead {
  readonly run: Run;
  readonly kept?: { readonly asker: Asker; readonly through: Through };
  /** The actor was another by the time it was built, so it is built again, never run. Says so in the end. */
  readonly moved?: () => Error;
}

/** How many answers for somebody who moved one caller passes by, before it reads for itself. */
export const MAX_MOVED = 3;

/**
 * One read through the stores, kept only under an identity that held wherever it was looked at. Facts are
 * the app's own objects: a `Set` that gained a friend while the rows were on their way let the friend's
 * rows in, and the key it was filed under is of who the actor was before.
 *
 * Whatever answered, the memo, a tier, another's read or this one's own, the caller looks at its OWN facts
 * last: whoever waited may have lost the friend that whoever read still has. Moved, it is `admitted` again,
 * rule, scope, `sql` and key, and asks the stores under the key it has now, so that all who waited with one
 * key are one read. After `MAX_MOVED` it reads alone, and that is kept nowhere; a rule or a scope that
 * moved the facts each time it was asked is refused, for what it listed last may be what it took away.
 *
 * What no look sees: a fact that `from()` reads after an `await` of its own, changed and changed back.
 */
export async function readHeld(ctx: Ctx, admitted: () => HeldRead): Promise<readonly object[]> {
  for (let passed = 0; ; passed += 1) {
    const { run, kept, moved } = admitted();
    if (moved !== undefined && passed < MAX_MOVED) continue;
    if (moved !== undefined) throw moved();
    if (kept === undefined || passed === MAX_MOVED) return await readAlone(ctx, run);
    const { asker, through } = kept;
    const read = async (): Promise<readonly object[]> => {
      const rows = await run();
      asker.look();
      if (asker.moved()) throw new MovedAnswer();
      return keepable(rows);
    };
    try {
      const rows = await readUnkept(() => through(read));
      asker.look();
      if (!asker.moved()) return rows;
    } catch (error) {
      if (!(error instanceof MovedAnswer)) throw error;
    }
  }
}

/** A read no store is asked for. It is one the request made all the same: see `noteReadIn`. */
const readAlone = (ctx: Ctx, run: Run): Promise<readonly object[]> =>
  placeOf(ctx, '').inside ? run() : current(ctx, run);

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

/** How old each memoized answer is (`answered`): final once it has settled. */
const madeAt = new WeakMap<Promise<unknown>, () => Moment>();

/**
 * A cache fill joins only what is no older than itself: its answer is stored for everyone. One made
 * outside a fill may hold, however deep, an older one of this request's or a near tier's.
 */
const joinable = (flight: Promise<unknown>): boolean => {
  const made = madeAt.get(flight);
  return made === undefined || mayFill(made());
};

const ignored = (): void => undefined;

/**
 * One execution per key per request: the first caller runs it, every caller after joins it. Inside a
 * transaction, per stretch of it with no write between, and once more when it is over (`eraOf`).
 *
 * This is the layer a query gets whether or not it declares `cache:` — an uncached read asked
 * once per row of a list is the N+1 the memo exists to collapse.
 */
export async function readOnce<T>(ctx: Ctx, key: string, run: () => Promise<T>): Promise<T> {
  const place = placeOf(ctx, key);
  let held = place.memo?.get(place.key);
  // Already answered or already being answered: the second reader waits on the first read
  // rather than starting a competing one. Awaiting a settled promise costs a microtask.
  if (held !== undefined && madeHere().order === 0) return (await held) as T;
  // In a fill, how old an answer is, is known once it is there. One too old is waited for as well: of
  // twenty that cannot use it, the first to read again then reads for all.
  while (held !== undefined && madeAt.get(held)?.().order !== 0) {
    await held.then(ignored, ignored);
    if (joinable(held)) return (await held) as T;
    const latest = place.memo?.get(place.key);
    if (latest === held) break;
    held = latest;
  }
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
  const { answer: flight, madeAt: made } = answered(() => (inside ? run() : current(ctx, run)));
  madeAt.set(flight, made);
  memo?.publish(key, flight);
  return flight;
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
      : fill(ctx, key, { ttlMs, negativeTtlMs }, tags, run),
  );
}
