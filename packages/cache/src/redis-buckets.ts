// The shared tier's tag -> keys layout and every command that reads or writes it. A bucket is a
// sorted set scored by when its member may be forgotten, so every write prunes the dead and a
// bucket holds live keys only; a bust reads it in pages. One slot per command, always: local
// on Redis Cluster and Dragonfly by construction, and plain commands the recording fake can hold.

import { CacheDriverUnavailableError } from './errors';
import type { RedisLike } from './redis';
import type { CacheTag } from './tags';
import { decodeCacheValue } from './value-codec';

/**
 * How long a member outlives its value key, in ms. The score is the WRITER's clock and the prune
 * is the next writer's: a pod running ahead would forget a member whose value key still lives, and
 * that key would serve stale with no tag left to reach it. Skew under the grace cannot do that.
 */
export const TAG_GRACE_MS = 60_000;

/** The `COUNT` hint of one `ZSCAN`. A whole bucket in one reply blocks the shared server. */
export const BUST_PAGE_SIZE = 1_000;

/** Value keys `UNLINK`ed per pipelined burst. Bounds client memory, not round trips. */
const UNLINK_BATCH = 1_024;

/** Members per `ZREM`, and how many of those are in flight at once. */
const SWEEP_CHUNK = 1_000;
const SWEEP_CONCURRENCY = 8;

/**
 * The bucket's own lease, which only ever GROWS: a 60s member must not shorten a bucket a 1h member
 * is in, or that value key becomes unreachable by tag. `EXPIRE … GT` treats a key with no TTL as
 * infinite, so a fresh bucket would keep none — read-then-set inside a script covers both, with no
 * Redis 7. The prune bounds a bucket that is written; this lease removes one that is not. As many keys
 * as share a slot.
 */
export const REDIS_TAG_LEASE_SCRIPT = `
local ttl = tonumber(ARGV[1])
for _, key in ipairs(KEYS) do
  local current = redis.call('TTL', key)
  if current < 0 or current < ttl then
    redis.call('EXPIRE', key, ttl)
  end
end
return 1
`.trim();

/**
 * Where a value lives: `c2:<build>:<key>`, or `c:<key>` for a tier that names no build, which is also
 * where 33.2 wrote every value. The id is escaped, so its `:` never moves into the key.
 */
export const valueKeyOf = (ns: string, build: string | null, key: string): string =>
  build === null ? `${ns}:c:${key}` : `${ns}:c2:${encodeURIComponent(build)}:${key}`;

/** The key the app used for a bucket's member, whichever build wrote it. */
export const nameOf = (ns: string, member: string): string => {
  const stored = member.slice(ns.length + 1);
  return stored.slice(stored.indexOf(':', stored.startsWith('c2:') ? 3 : 0) + 1);
};

/**
 * The key layout. `t2:` is a TAG's bucket and `e2:` its ENTITY's index — one key is never both, or a
 * row bust over-reaches. The `2` is the sorted-set generation: a v30 pod's `t:`/`e:` plain sets
 * never collide with these on a shared server, and expire on their own lease.
 *
 * `{entity}` is a Redis Cluster hash tag, not decoration: a row's bucket and its collection's
 * hash to one slot.
 */
export function bucketLayout(ns: string) {
  const tagKey = (owned: CacheTag): string =>
    owned.id === undefined
      ? `${ns}:t2:{${owned.entity}}`
      : `${ns}:t2:{${owned.entity}}:${owned.id}`;
  const entityKey = (entity: string): string => `${ns}:e2:{${entity}}`;
  return {
    /** The bare collection tag's bucket — the one a collection bust sweeps but never reads. */
    collectionBucketOf: (entity: string): string => tagKey({ entity }),
    /** A write joins its tag's bucket plus its entity's index. */
    writeBucketsFor: (owned: CacheTag): string[] => [tagKey(owned), entityKey(owned.entity)],
    /**
     * `tagMatches` in keys. A COLLECTION bust reads the entity index, which holds every key of the
     * entity. A ROW bust reads its own bucket and the bare collection tag's — never the index, or
     * `post:2` dies with `post:1`.
     */
    bustBucketsFor: (owned: CacheTag): string[] =>
      owned.id === undefined
        ? [entityKey(owned.entity)]
        : [tagKey(owned), tagKey({ entity: owned.entity })],
    /**
     * The buckets a bust CLEANS, a superset of what it reads. A row bust never reads the index but
     * must still `ZREM` what it deleted from it; a collection bust cleans the collection tag's
     * bucket it skipped reading. Removing can never over-reach: only what this bust deleted leaves.
     */
    sweepBucketsFor: (owned: CacheTag): string[] =>
      owned.id === undefined
        ? [entityKey(owned.entity), tagKey({ entity: owned.entity })]
        : [tagKey(owned), tagKey({ entity: owned.entity }), entityKey(owned.entity)],
  };
}

/**
 * Join `member` to every bucket, prune the dead, and extend the lease — three commands per bucket,
 * issued together, so one pipelined round trip. The order within a bucket is irrelevant: the prune
 * removes only members whose score is already past, and this member's lies `ttl + grace` ahead.
 */
export async function joinBuckets(
  client: RedisLike,
  buckets: readonly string[],
  member: string,
  now: number,
  ttlMs: number,
): Promise<void> {
  const score = String(Math.ceil(now + ttlMs) + TAG_GRACE_MS);
  const leaseSeconds = String(Math.ceil((ttlMs + TAG_GRACE_MS) / 1_000));
  await Promise.all(
    buckets.flatMap((bucket) => [
      client.send('ZADD', [bucket, score, member]),
      client.send('ZREMRANGEBYSCORE', [bucket, '-inf', `(${String(now)}`]),
      client.send('EVAL', [REDIS_TAG_LEASE_SCRIPT, '1', bucket, leaseSeconds]),
    ]),
  );
}

/**
 * `ZSCORE` answered nil for some bucket: a bust removed this member while its write was in the
 * air. Only a literal `null` counts — a reply this cannot read is not evidence, and reading one as
 * "gone" deletes every value the tier writes.
 */
export async function lostMembership(
  client: RedisLike,
  buckets: readonly string[],
  member: string,
): Promise<boolean> {
  const scores = await Promise.all(
    buckets.map((bucket) => client.send('ZSCORE', [bucket, member])),
  );
  return scores.some((reply) => reply === null);
}

/** `[cursor, [member, score, …]]` — flat in RESP2 and RESP3 alike; `[member, score]` pairs read too. */
function scanPage(
  reply: unknown,
  bucket: string,
): { readonly cursor: string; entries: [string, string][] } {
  if (!Array.isArray(reply) || reply.length !== 2 || !Array.isArray(reply[1])) {
    throw unreadable(bucket);
  }
  const [cursor, flat] = reply as [unknown, unknown[]];
  if (typeof cursor !== 'string' && typeof cursor !== 'number') throw unreadable(bucket);
  const pairs = flat.every(Array.isArray)
    ? (flat as unknown[][]).map(([member, score]) => [member, score])
    : flat.flatMap((member, i) => (i % 2 === 0 ? [[member, flat[i + 1]]] : []));
  // RESP3 answers a score as a double, RESP2 as text: either is kept as the text `ZADD` takes.
  const entries = pairs.map(([member, score]) => {
    if (typeof member !== 'string') throw unreadable(bucket);
    if (typeof score !== 'string' && typeof score !== 'number') throw unreadable(bucket);
    return [member, String(score)] as [string, string];
  });
  return { cursor: String(cursor), entries };
}

const unreadable = (bucket: string): CacheDriverUnavailableError =>
  new CacheDriverUnavailableError({
    driver: 'redis',
    cause: `ZSCAN on "${bucket}" answered a reply that is not a cursor and a member list`,
    fix: 'redis-cli -u "$REDIS_URL" HELLO — the tier needs a Redis or Valkey server speaking RESP2 or RESP3; point REDIS_URL at one',
  });

/**
 * Every member of one bucket with its score, `ZSCAN … COUNT BUST_PAGE_SIZE` per round trip. `ZSCAN`, never a
 * score cursor: Redis guarantees a scan returns every member present from its first call to its
 * last, whatever is added, removed or re-scored meanwhile. A `(score, offset)` cursor broke on
 * exactly those — a concurrent prune of a read page of tied dead members, or a re-write moving a
 * read tie member up, shifted the offset past live keys, which served stale until TTL. A scan
 * may return a member twice; the map dedupes. The score is what a refused delete is re-joined at.
 */
export async function readBucket(client: RedisLike, bucket: string): Promise<Map<string, string>> {
  const members = new Map<string, string>();
  let cursor = '0';
  do {
    const reply = await client.send('ZSCAN', [bucket, cursor, 'COUNT', String(BUST_PAGE_SIZE)]);
    const page = scanPage(reply, bucket);
    for (const [member, score] of page.entries) members.set(member, score);
    cursor = page.cursor;
  } while (cursor !== '0');
  return members;
}

/** `UNLINK` each key on its own (slot-local), pipelined per batch; which ones died is the answer. */
export async function unlinkAll(
  client: RedisLike,
  keys: readonly string[],
): Promise<{ readonly deleted: Set<string>; readonly failures: unknown[] }> {
  const deleted = new Set<string>();
  const failures: unknown[] = [];
  for (let start = 0; start < keys.length; start += UNLINK_BATCH) {
    const batch = keys.slice(start, start + UNLINK_BATCH);
    const settled = await Promise.allSettled(batch.map((key) => client.send('UNLINK', [key])));
    settled.forEach((result, index) => {
      const key = batch[index];
      if (key === undefined) return;
      if (result.status === 'fulfilled') deleted.add(key);
      else failures.push(result.reason);
    });
  }
  return { deleted, failures };
}

/** Which members each bucket really lost, and every `ZREM` the store refused. */
export interface SweepResult {
  readonly removed: Map<string, Set<string>>;
  readonly failures: unknown[];
}

/**
 * `ZREM` the members from every bucket named, `SWEEP_CONCURRENCY` commands in flight. Settled, never
 * rejected: a refused chunk leaves its members where they were, which is a bucket still reaching
 * them, and the caller must still delete the values the chunks that WERE removed point at.
 */
export async function sweepBuckets(
  client: RedisLike,
  gone: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<SweepResult> {
  const removed = new Map<string, Set<string>>();
  const failures: unknown[] = [];
  const work: (() => Promise<void>)[] = [];
  for (const [bucket, members] of gone) {
    const list = [...members];
    for (let start = 0; start < list.length; start += SWEEP_CHUNK) {
      const chunk = list.slice(start, start + SWEEP_CHUNK);
      work.push(() =>
        client.send('ZREM', [bucket, ...chunk]).then(
          () => {
            const into = removed.get(bucket) ?? new Set<string>();
            for (const member of chunk) into.add(member);
            removed.set(bucket, into);
          },
          (reason: unknown) => {
            failures.push(reason);
          },
        ),
      );
    }
  }
  await inFlight(work);
  return { removed, failures };
}

/** Run `work`, `SWEEP_CONCURRENCY` at a time. Each task settles its own failure. */
async function inFlight(work: readonly (() => Promise<void>)[]): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < work.length) {
      const task = work[next];
      next += 1;
      if (task !== undefined) await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, work.length) }, worker));
}

/**
 * Put back every member whose value key the store refused to delete, in each bucket the sweep took
 * it out of, at the score its bucket read gave it — so the retry the error asks for still reaches
 * it. `SWEEP_CHUNK` members per `ZADD`, `SWEEP_CONCURRENCY` in flight, as the sweep: a large bust
 * whose deletes failed must not answer with one command per member per bucket. Each `ZADD` is
 * followed by the bucket's lease: one the sweep emptied is re-created by it, and a bucket with no
 * TTL outlives every value it names. Settled: what the store refuses is reported, never thrown.
 */
export async function rejoinBuckets(
  client: RedisLike,
  removed: ReadonlyMap<string, ReadonlySet<string>>,
  survivors: ReadonlyMap<string, string>,
  now: number,
): Promise<unknown[]> {
  if (survivors.size === 0) return [];
  const failures: unknown[] = [];
  const work: (() => Promise<void>)[] = [];
  for (const [bucket, members] of removed) {
    const back = [...members].flatMap((member) => {
      const score = survivors.get(member);
      return score === undefined ? [] : [[score, member] as const];
    });
    for (let start = 0; start < back.length; start += SWEEP_CHUNK) {
      const chunk = back.slice(start, start + SWEEP_CHUNK);
      const latest = Math.max(...chunk.map(([score]) => Number(score)));
      const lease = String(Math.max(1, Math.ceil((latest - now) / 1_000)));
      // `GT` (Redis 6.2+): a fill that re-joined since, at a LATER score, keeps it. The read score
      // written over it made the membership prunable while the fill's value still lived.
      const args = [bucket, 'GT', ...chunk.flat()];
      work.push(() =>
        client
          .send('ZADD', args)
          .then(() => client.send('EVAL', [REDIS_TAG_LEASE_SCRIPT, '1', bucket, lease]))
          .then(
            () => undefined,
            (reason: unknown) => void failures.push(reason),
          ),
      );
    }
  }
  await inFlight(work);
  return failures;
}

/**
 * Which of `members` were written under `tag` — read off each value's own stored tag list, for a
 * bucket a bust swept but never read. A value that cannot be read answers yes: an extra member
 * costs a miss, a missing one serves stale. Only on a refused delete, `SWEEP_CONCURRENCY` at once.
 */
export async function writtenUnder(
  client: RedisLike,
  members: ReadonlySet<string>,
  tag: string,
): Promise<Set<string>> {
  const held = new Set<string>();
  const work = [...members].map((member) => async (): Promise<void> => {
    const tags = await client.get(member).then(storedTags, () => undefined);
    if (tags === undefined || tags.includes(tag)) held.add(member);
  });
  await inFlight(work);
  return held;
}

/** The `t` list of a stored entry, or `undefined` when the text is gone or not one. */
function storedTags(text: string | null): readonly string[] | undefined {
  if (text === null) return undefined;
  try {
    const entry = decodeCacheValue(text);
    const tags = typeof entry === 'object' && entry !== null ? Reflect.get(entry, 't') : undefined;
    return Array.isArray(tags) ? tags.filter((each) => typeof each === 'string') : undefined;
  } catch {
    return undefined;
  }
}
