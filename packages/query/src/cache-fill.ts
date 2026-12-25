/**
 * The fill of a cached read, through the tiers `@ultimat3/cache` has registered: which ladder is
 * asked, and which of the rows this process read already may be part of an entry served to everyone.
 */

import type { CacheFence, CacheStack, CacheTag, CacheTier, TierFence } from '@ultimat3/cache';
import { bestEffort, cacheStack, nowMs, registeredTiers, sampleFence } from '@ultimat3/cache';
import type { Clock, Ctx } from '@ultimat3/core';
import { withPrimaryReads } from '@ultimat3/db';
import {
  cacheFill,
  type Moment,
  madeHere,
  momentNow,
  usedFrom,
} from '@ultimat3/entity/internal/memory-tx';

/** The registered tiers under one clock, and what is known of their busts. */
interface Ladder {
  readonly tiers: readonly CacheTier[];
  readonly clock: Clock;
  readonly stack: CacheStack;
  /** Those other processes write too. */
  readonly shared: readonly CacheTier[];
  /** By entity, the last asked about last; `''` is an entry with no tag. */
  readonly quiet: Map<string, Quiet>;
  /** The stack inside a fill, and which fill. */
  nested?: { readonly within: Moment; readonly stack: CacheStack };
}

/**
 * One ladder per (registry, clock) — never one per read.
 *
 * `cacheStack` owns a single-flight map, so a stack built per call joins nothing and the
 * cross-request stampede guard would be a no-op. Keyed on the clock because the stack's expiry
 * decision and the tiers' own have to agree: a tier registered with a frozen clock under a stack
 * reading the wall clock calls every entry expired, which is the shape that made the old read
 * tier undrivable by a test.
 */
const ladders = new WeakMap<Clock, Ladder>();

const sameTiers = (a: readonly CacheTier[], b: readonly CacheTier[]): boolean =>
  a.length === b.length && a.every((tier, index) => tier === b[index]);

const isShared = (tier: CacheTier): boolean => tier.fence !== undefined;

function ladderFor(clock: Clock): Ladder {
  const tiers = registeredTiers();
  const held = ladders.get(clock);
  // Rebuilt whenever the registry changes — a boot that registers the shared tier after the first
  // read, and `resetTiers()` between suites. Compared element-wise by identity: a tier object is
  // registered once and never mutated, so two equal lists are the same ladder.
  if (held !== undefined && sameTiers(held.tiers, tiers)) return held;
  const stack = cacheStack(tiers, { clock });
  const next = { tiers, clock, stack, shared: tiers.filter(isShared), quiet: new Map() };
  ladders.set(clock, next);
  return next;
}

/**
 * The stack to ask here. Inside a fill the answer becomes part of an entry everyone is served, so
 * `request-memo` is passed by, which hears only of its own request's busts. With a shared tier so is
 * every nearer one: another server's bust clears the shared one before this process hears of it. With
 * no shared tier the process's own are asked, for its bust reaches them.
 *
 * One per fill's beginning, never the ladder's own: a stack joins the load in flight for a key, and
 * one an earlier fill began may have read its rows before the bust this one came after.
 */
function stackHere(ladder: Ladder): CacheStack {
  const within = madeHere();
  if (within.order === 0) return ladder.stack;
  const held = ladder.nested;
  if (held?.within.order === within.order && held.within.primary === within.primary) {
    return held.stack;
  }
  const { shared, tiers, clock } = ladder;
  const near = tiers.filter((tier) => tier.name !== 'request-memo');
  const stack = cacheStack(shared.length > 0 ? shared : near, { clock });
  ladder.nested = { within, stack };
  return stack;
}

/** Some entities, asked about together. */
interface Asked {
  readonly at: number;
  readonly began: Promise<number>;
  /**
   * By tier, then by entity. `undefined` until every tier has answered: `began` is taken after that,
   * so for whoever asks in the meantime it is late enough.
   */
  fences: readonly (readonly (TierFence | undefined)[] | undefined)[] | undefined;
}

/** Since `asked.began`, one entity was not busted: here, nor in a tier other processes share. */
interface Quiet {
  readonly asked: Asked;
  /** Which of `asked` it is. */
  readonly nth: number;
  readonly here: CacheFence;
}

/**
 * How long one is relied on: an entry with no tag, or not all of its tags, is made of nothing older,
 * and a tier that lost an answer holds up no fill after that.
 */
const QUIET_MS = 5_000;

const isYoung = ({ asked }: Quiet, clock: Clock): boolean => {
  const age = nowMs(clock) - asked.at;
  return age >= 0 && age < QUIET_MS;
};

/** How many entities are asked about at once: one command each, in one burst, every `QUIET_MS`. */
const ASKED_TOGETHER = 64;

/**
 * Asks about `entity`, and in the same burst about those used last that are due as well, so they share
 * one `began`. With one each, a page of widgets with a tag each, awaited one by one, would read the
 * query they share once a widget: every `began` would be later than the answer the one before it read.
 */
function askAgain({ shared, clock, quiet }: Ladder, entity: string): Promise<number> {
  const over = [...quiet]
    .filter(([name, held]) => name !== entity && !(isYoung(held, clock) && held.here.isValid()))
    .slice(1 - ASKED_TOGETHER);
  const names = [entity, ...over.map(([name]) => name)];
  const scopes = names.map((name) => ({ tags: name === '' ? [] : [{ entity: name }] }));
  // One call a tier: when it is away that is one line in the log, not one an entity.
  const answers = shared.map((tier) =>
    bestEffort(tier.name, 'get', entity, () =>
      Promise.all(scopes.map(async (scope) => tier.fence?.(scope))),
    ),
  );
  const asked: Asked = {
    at: nowMs(clock),
    fences: undefined,
    // The moment is taken once every tier has answered: a row read after it is after the samples.
    began: Promise.all(answers).then((fences) => {
      asked.fences = fences;
      return momentNow().order;
    }),
  };
  for (const [nth, name] of names.entries()) {
    quiet.set(name, { asked, nth, here: sampleFence(scopes[nth] ?? {}) });
  }
  return asked.began;
}

async function stillQuiet({ asked, nth, here }: Quiet, { shared }: Ladder, entity: string) {
  if (!here.isValid()) return false;
  const verdicts = (asked.fences ?? []).map((fences, at) => {
    const [tier, fence] = [shared[at], fences?.[nth]];
    // One that could not be asked vouches for nothing.
    if (tier === undefined || fence === undefined) return undefined;
    return bestEffort(tier.name, 'get', entity, () => fence.verdict());
  });
  return (await Promise.all(verdicts)).every((verdict) => verdict === 'valid');
}

/**
 * Since when a row may be part of an entry on `entity`. Asked once the stack has sampled the fence of
 * its own fill, and only then: a bust before that sample is seen here, a later one by that fence after
 * the `set`. One still being taken, or taken while this asked, began after that sample too.
 */
async function quietSince(ladder: Ladder, entity: string): Promise<number> {
  const { quiet, clock } = ladder;
  const held = quiet.get(entity);
  if (held !== undefined) {
    // Filed again at the end: a `Map` keeps the order, and the last asked about are asked together.
    quiet.delete(entity);
    quiet.set(entity, held);
    if (isYoung(held, clock) && (await stillQuiet(held, ladder, entity))) return held.asked.began;
  }
  const since = quiet.get(entity);
  return since === undefined || since === held ? askAgain(ladder, entity) : since.asked.began;
}

/** The two leases a filled entry may take: a value's, and a `null`'s when it differs. */
interface Leases {
  readonly ttlMs: number | null;
  readonly negativeTtlMs: number | null;
}

/**
 * The read itself, through the registered tiers and no store of this package's own. Runs once per key
 * per request; the rest join it at the memo above (`readOnce`).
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
 *
 * Nor may it be made of a row the request read before that bust, preloaded or in its memo. What it
 * read since will do, so a loop over a page of cached lookups is still one statement (`quietSince`).
 */
export async function fill<T>(
  ctx: Ctx,
  key: string,
  { ttlMs, negativeTtlMs }: Leases,
  tags: readonly CacheTag[],
  run: () => Promise<T>,
): Promise<T> {
  const load = tags.length === 0 ? run : () => withPrimaryReads(run);
  const ladder = ladderFor(ctx.clock);
  const entities = tags.length === 0 ? [''] : [...new Set(tags.map(({ entity }) => entity))];
  const since = () => Promise.all(entities.map((entity) => quietSince(ladder, entity)));
  // `null` is "the caller named none", never "never": every tier refuses a non-positive `ttlMs`
  // and none has an immortal entry to offer, so omitting it falls to the tier's own default.
  // `negativeTtlMs` is the stack's to apply (`ttlOptionsFor`): it alone knows the load was a null.
  let loaded = false;
  const read = async () => {
    loaded = true;
    return cacheFill(Math.max(...(await since())), load);
  };
  const answer = await stackHere(ladder).read(key, read, {
    ...(ttlMs === null ? {} : { ttlMs }),
    ...(negativeTtlMs === null ? {} : { negativeTtlMs }),
    tags,
  });
  // A tier's answer, or another reader's: no older than the fill it is asked in, and no more is known.
  if (!loaded) usedFrom(madeHere().order);
  return answer;
}
