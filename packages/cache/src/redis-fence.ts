// The fence, held in Redis. `fence.ts` is module state: it cannot see a bust another replica ran
// until the broadcast arrives, and a lost broadcast means never. A per-tag generation in the
// shared store is the one thing both replicas read. Plain `SET`/`MGET`, so the fake proves every
// interleaving (`redis-fence.test.ts`).
//
// One rule, and nothing else has to happen for it to hold: an entry carries the generations of its
// tags from before its load, a bust replaces them, and the entry is an answer only while each is still
// there and the same. What a bust sweeps and deletes afterwards is memory, and what a pod of 33.4
// reads, which knows no generation of an entry.

import type { FenceScope } from './fence';
import { REDIS_TAG_LEASE_SCRIPT } from './redis-buckets';
import type { CacheTag } from './tags';
import type { FenceVerdict, TierFence } from './tier-fence';

/** The slice of the client a generation needs. `RedisLike` satisfies it. */
export interface GenerationClient {
  send(command: string, args: string[]): Promise<unknown>;
}

/**
 * How long a generation lasts by itself, and past the last entry built under it: longer than a load
 * takes. One that is gone is a miss for whatever was built under it, never an old value.
 */
export const GENERATION_LEASE_MS = 120_000;

/** Replaced by a bust of ANYTHING of its entity, a row or the collection. */
const ANY = 'a';

/**
 * `tagMatches` in keys, the way `redis.ts`'s buckets are. Three kinds of generation an entity:
 * `r:<id>` moves on a bust of that row, `c` on a collection bust, `a` on any. A row fill is hit by its
 * own row and by the collection; a collection fill by anything. One counter per entity would decline
 * every row fill while any OTHER row was being written.
 *
 * The keys of one entity start alike, and `{entity}` is the Cluster hash tag the buckets already carry:
 * one slot, so one command, however many rows there are.
 */
const entityStart = (ns: string, entity: string): string => `${ns}:g:{${entity}}:`;

/** Entity start → which of its generations. */
export type Watched = ReadonlyMap<string, readonly string[]>;

/** Entity start → which → the stamp there, `null` when there is none. An entry keeps it as its `g`. */
export type Generations = ReadonlyMap<string, Readonly<Record<string, string | null>>>;

/**
 * The generations that decide about what carries `tags`: `a` alone where the collection is one of them,
 * else the rows and `c`, and `a` to spare the asking (`since`).
 */
export function watchedBy(ns: string, tags: readonly CacheTag[]): Watched {
  const watched = new Map<string, Set<string>>();
  for (const { entity, id } of tags) {
    const start = entityStart(ns, entity);
    const which = watched.get(start) ?? new Set([ANY]);
    watched.set(start, which);
    if (id !== undefined) which.add('c').add(`r:${id}`);
  }
  for (const { entity, id } of tags) {
    if (id === undefined) watched.set(entityStart(ns, entity), new Set([ANY]));
  }
  return new Map([...watched].map(([start, which]) => [start, [...which]]));
}

const keysOf = (watched: Watched): string[] =>
  [...watched].flatMap(([start, which]) => which.map((each) => start + each));

/** `SET` takes one key. Issued together, so all of them are one round trip. */
const writeAll = (
  client: GenerationClient,
  keys: readonly string[],
  ...only: readonly 'NX'[]
): Promise<unknown> => {
  // Fresh and random, never `INCR`: a counter that expired restarts at 1 and can repeat a value.
  const stamp = crypto.randomUUID();
  const lease = String(GENERATION_LEASE_MS);
  return Promise.all(keys.map((key) => client.send('SET', [key, stamp, 'PX', lease, ...only])));
};

/**
 * The write half, run by a bust BEFORE it reads its buckets: from here on nothing built earlier is
 * an answer, whether or not the bust lives to delete it. `a` first: a reader asks nothing else until
 * it has moved.
 */
export async function bumpGenerations(
  client: GenerationClient,
  ns: string,
  tags: readonly CacheTag[],
): Promise<void> {
  const keys = tags.flatMap(({ entity, id }) => {
    const start = entityStart(ns, entity);
    return [start + ANY, start + (id === undefined ? 'c' : `r:${id}`)];
  });
  await writeAll(client, [...new Set(keys)]);
}

async function readGenerations(client: GenerationClient, watched: Watched): Promise<Generations> {
  const read = await Promise.all(
    [...watched].map(async ([start, which]) => {
      const reply = await client.send(
        'MGET',
        which.map((each) => start + each),
      );
      const held: readonly unknown[] = Array.isArray(reply) ? reply : [];
      const stamps = which.map((each, i) => [each, typeof held[i] === 'string' ? held[i] : null]);
      return [start, Object.fromEntries(stamps)] as const;
    }),
  );
  return new Map(read);
}

/** `a` of each entity: all that `since` asks where nothing of it was busted. */
export const readAny = (client: GenerationClient, starts: Iterable<string>): Promise<Generations> =>
  readGenerations(client, new Map([...starts].map((start) => [start, [ANY]])));

/**
 * What something about to be built is built under: each generation as it stands, begun where there
 * is none. Read again after that, since another fill or a bust may have begun it first.
 */
export async function openGenerations(
  client: GenerationClient,
  watched: Watched,
): Promise<Generations> {
  const held = await readGenerations(client, watched);
  const missing = new Map<string, string[]>();
  for (const [start, stamps] of held) {
    const none = Object.keys(stamps).filter((each) => stamps[each] === null);
    if (none.length > 0) missing.set(start, none);
  }
  if (missing.size === 0) return held;
  await writeAll(client, keysOf(missing), 'NX');
  const begun = await readGenerations(client, missing);
  return new Map(
    [...held].map(([start, stamps]) => [start, { ...stamps, ...begun.get(start) }] as const),
  );
}

/** Before an entry of `ttlMs` is written: its generations outlive it. A lease here only grows. */
export async function keepGenerations(
  client: GenerationClient,
  watched: Watched,
  ttlMs: number,
): Promise<void> {
  const seconds = String(Math.ceil((ttlMs + GENERATION_LEASE_MS) / 1_000));
  await Promise.all(
    [...watched].map(([start, which]) => {
      const keys = which.map((each) => start + each);
      return client.send('EVAL', [REDIS_TAG_LEASE_SCRIPT, String(keys.length), ...keys, seconds]);
    }),
  );
}

/** The part of a sample an entry is built under. What was never sampled is `null`, and no answer. */
export const builtUnder = (sampled: Generations, watched: Watched): Generations =>
  new Map(
    [...watched].map(([start, which]) => {
      const stamps = sampled.get(start);
      return [start, Object.fromEntries(which.map((each) => [each, stamps?.[each] ?? null]))];
    }),
  );

/**
 * What became of the generations something was `built` under. `stands`: each is there and the same.
 * `moved`: one is another now. `lost`: one is gone, or never was there.
 *
 * `a` first. No bust of the entity leaves it, so while it is the same every other one is too, and an
 * entry of a thousand rows asks one key. Only once it has moved are the rows compared. `asked` is what
 * the caller read of it beside something else.
 */
export async function since(
  client: GenerationClient,
  built: Generations,
  asked: Generations = new Map(),
): Promise<'stands' | 'moved' | 'lost'> {
  const unasked = await readAny(
    client,
    [...built.keys()].filter((start) => !asked.has(start)),
  );
  const pairs: (readonly [was: string | null, is: string | null])[] = [];
  const unsure = new Map<string, readonly string[]>();
  for (const [start, stamps] of built) {
    const was = stamps[ANY] ?? null;
    const is = (asked.get(start) ?? unasked.get(start))?.[ANY] ?? null;
    if (was !== null && was === is) continue;
    const rows = Object.keys(stamps).filter((each) => each !== ANY);
    if (rows.length === 0) pairs.push([was, is]);
    else unsure.set(start, rows);
  }
  for (const [start, now] of await readGenerations(client, unsure)) {
    const stamps = built.get(start);
    for (const each of Object.keys(now)) pairs.push([stamps?.[each] ?? null, now[each] ?? null]);
  }
  if (pairs.some(([was, is]) => was !== null && is !== null && was !== is)) return 'moved';
  return pairs.some(([was, is]) => was === null || is === null) ? 'lost' : 'stands';
}

/** Fence → what it sampled, for the `set` of the fill it guards (`sampledBy`). */
const samples = new WeakMap<TierFence, Generations>();

const UNSAMPLED: Generations = new Map();

/**
 * What the fill's `fence` sampled before its load. Nothing, for a fence this module did not take (the
 * tier could not be asked): never a sample taken now, which is after the load, and would call a value
 * read before a bust built under it. Under nothing, it is no answer to anybody.
 */
export const sampledBy = (fence: TierFence): Generations => samples.get(fence) ?? UNSAMPLED;

const VERDICT = { stands: 'valid', moved: 'busted', lost: 'unprovable' } as const;

/** The read half: sample now, and answer later whether anything covered moved in between. */
export async function sampleGenerations(
  client: GenerationClient,
  ns: string,
  scope: FenceScope,
): Promise<TierFence> {
  const covered = [...(scope.tags ?? [])];
  const sampled = await openGenerations(client, watchedBy(ns, covered));

  const fence: TierFence = {
    // Unlike the in-process ring there is no history to reach back into: a tag that arrives after the
    // sample was never read, so nothing can be said about it (`builtUnder`).
    cover: (next: FenceScope): void => void covered.push(...(next.tags ?? [])),

    // `moved` is a bust, or a fill that began a lost one again: near tiers let go for either. `lost` is
    // a lease that ran out, which says nothing of the value.
    verdict: async (): Promise<FenceVerdict> =>
      VERDICT[await since(client, builtUnder(sampled, watchedBy(ns, covered)))],
  };
  samples.set(fence, sampled);
  return fence;
}
