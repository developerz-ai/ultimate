// The fence, held in Redis. `fence.ts` is module state: it cannot see a bust another replica ran
// until the broadcast arrives, and a lost broadcast means never. A per-tag generation in the
// shared store is the one thing both replicas read, and `redis-fence.test.ts` proves every
// interleaving on the fake.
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

/** Generation key → the stamp there, `null` when there is none. An entry keeps its own as its `g`. */
export type Generations = ReadonlyMap<string, string | null>;

/**
 * `tagMatches` in keys, the way `redis.ts`'s buckets are. Three generations an entity: `r:<id>` moves on
 * a bust of that row, `c` on a collection bust, `a` on any. A row fill is hit by its own row and by the
 * collection; a collection fill by anything. One counter per entity would decline every row fill while
 * any OTHER row was being written.
 */
const keyOf = (ns: string, entity: string, which: string): string => `${ns}:g:{${entity}}:${which}`;

const unique = (keys: readonly string[]): string[] => [...new Set(keys)];

/** The generations that decide about what carries `tags`. */
export const watchedBy = (ns: string, tags: readonly CacheTag[]): string[] =>
  unique(
    tags.flatMap(({ entity, id }) =>
      id === undefined
        ? [keyOf(ns, entity, 'a')]
        : [keyOf(ns, entity, `r:${id}`), keyOf(ns, entity, 'c')],
    ),
  );

/**
 * The keys of each entity, for one command: `{entity}` is the Cluster hash tag the buckets carry too, so
 * they share a slot. A command a key was thousands at once for one entry of a thousand rows.
 */
function byEntity(keys: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const key of keys) {
    const slot = key.slice(0, key.indexOf('}'));
    const group = groups.get(slot);
    if (group === undefined) groups.set(slot, [key]);
    else group.push(key);
  }
  return [...groups.values()];
}

/**
 * Every generation of an entity that one bust moves, in ONE step. In two, a fill could sample the one
 * already moved and read an entry that still stood by the other: it kept the old rows under a new stamp.
 */
export const REDIS_BUST_SCRIPT = `
for _, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'PX', ARGV[2])
end
return 1
`.trim();

/**
 * The write half, run by a bust BEFORE it reads its buckets: from here on nothing built earlier is
 * an answer, whether or not the bust lives to delete it.
 */
export async function bumpGenerations(
  client: GenerationClient,
  ns: string,
  tags: readonly CacheTag[],
): Promise<void> {
  const moved = unique(
    tags.flatMap(({ entity, id }) => [
      keyOf(ns, entity, id === undefined ? 'c' : `r:${id}`),
      keyOf(ns, entity, 'a'),
    ]),
  );
  const entities = byEntity(moved);
  // Two entities are two slots, so two steps: a fill that began between them is overtaken by a second round.
  for (let round = 0; round < Math.min(entities.length, 2); round += 1) {
    // Fresh and random, never `INCR`: a counter that expired restarts at 1 and can repeat a value.
    const stamp = [crypto.randomUUID(), String(GENERATION_LEASE_MS)];
    await Promise.all(
      entities.map((keys) =>
        client.send('EVAL', [REDIS_BUST_SCRIPT, String(keys.length), ...keys, ...stamp]),
      ),
    );
  }
}

/** One command an entity, each answering with the values of its keys, in their order. */
async function answered(
  keys: readonly string[],
  ask: (keys: string[]) => Promise<unknown>,
): Promise<Generations> {
  const read = await Promise.all(
    byEntity(keys).map(async (group) => {
      const reply = await ask(group);
      const held: readonly unknown[] = Array.isArray(reply) ? reply : [];
      return group.map((key, i) => [key, typeof held[i] === 'string' ? held[i] : null] as const);
    }),
  );
  return new Map(read.flat());
}

export const readGenerations = (
  client: GenerationClient,
  watched: readonly string[],
): Promise<Generations> => answered(watched, (keys) => client.send('MGET', keys));

/**
 * Begin each generation of an entity that has none, and answer with every one as it then stands: another
 * fill, or a bust, may have begun it first. A command a key was 1,001 of them for a list of 1,000 rows.
 */
export const REDIS_BEGIN_SCRIPT = `
local held = {}
for at, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'PX', ARGV[2], 'NX')
  held[at] = redis.call('GET', key)
end
return held
`.trim();

/** What something about to be built is built under: each generation as it stands, begun where there is none. */
export async function openGenerations(
  client: GenerationClient,
  watched: readonly string[],
): Promise<Generations> {
  const held = await readGenerations(client, watched);
  const missing = watched.filter((key) => held.get(key) === null);
  if (missing.length === 0) return held;
  const stamp = [crypto.randomUUID(), String(GENERATION_LEASE_MS)];
  const begun = await answered(missing, (keys) =>
    client.send('EVAL', [REDIS_BEGIN_SCRIPT, String(keys.length), ...keys, ...stamp]),
  );
  return new Map([...held, ...begun]);
}

/** Before an entry of `ttlMs` is written: its generations outlive it. A lease here only grows. */
export async function keepGenerations(
  client: GenerationClient,
  watched: readonly string[],
  ttlMs: number,
): Promise<void> {
  const seconds = String(Math.ceil((ttlMs + GENERATION_LEASE_MS) / 1_000));
  await Promise.all(
    byEntity(watched).map((keys) =>
      client.send('EVAL', [REDIS_TAG_LEASE_SCRIPT, String(keys.length), ...keys, seconds]),
    ),
  );
}

/** The part of a sample an entry is built under. What was never sampled is `null`, and no answer. */
export const builtUnder = (sampled: Generations, watched: readonly string[]): Generations =>
  new Map(watched.map((key) => [key, sampled.get(key) ?? null]));

/**
 * What became of the generations something was `built` under. `stands`: each is there and the same.
 * `moved`: one is another now. `lost`: one is gone, or never was there. `asked` is what the caller read
 * of them beside something else.
 */
export async function since(
  client: GenerationClient,
  built: Generations,
  asked: Generations = new Map(),
): Promise<'stands' | 'moved' | 'lost'> {
  const unasked = [...built.keys()].filter((key) => !asked.has(key));
  const now = new Map([...asked, ...(await readGenerations(client, unasked))]);
  const pairs = [...built].map(([key, was]) => [was, now.get(key) ?? null] as const);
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
