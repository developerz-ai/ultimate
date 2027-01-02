// Tier 2: shared cache over core's `redisClient()` (no client dependency — the runtime ships one).
// A tag -> keys bucket is maintained alongside every write (`redis-buckets.ts`), so a bust reads
// what it must delete instead of scanning with KEYS — O(n) over the whole server, an outage
// shipped as the invalidation path.

import type { Clock } from '@ultimat3/core';
import { appVersion, DEFAULT_APP_VERSION, logger, systemClock } from '@ultimat3/core';
import { installedBuildId } from '@ultimat3/core/adapter';
import type { DeadlineTimer } from '@ultimat3/core/outbound';
import { redisClient } from '@ultimat3/core/redis';
import { CacheDriverUnavailableError, CacheTooLargeError } from './errors';
import type { FenceScope } from './fence';
import {
  bucketLayout,
  joinBuckets,
  lostMembership,
  nameOf,
  readBucket,
  rejoinBuckets,
  sweepBuckets,
  unlinkAll,
  valueKeyOf,
  writtenUnder,
} from './redis-buckets';
import type { DeadlinedRedis } from './redis-deadline';
import { DEFAULT_REDIS_COMMAND_TIMEOUT_MS, withinDeadline } from './redis-deadline';
import type { Generations } from './redis-fence';
import {
  builtUnder,
  bumpGenerations,
  keepGenerations,
  openGenerations,
  readGenerations,
  sampledBy,
  sampleGenerations,
  since,
  watchedBy,
} from './redis-fence';
import type { CacheTag } from './tags';
import { heldTags, parseTag, serializeTag } from './tags';
import { assertFiniteCapacity, assertFiniteDurationMs } from './tier-bounds';
import type { TierFence } from './tier-fence';
import type {
  CacheEntry,
  CacheSetOptions,
  CacheTier,
  Rng,
  TierInvalidation,
  TtlJitter,
} from './tiers';
import { assertJitterFraction, assertTtl, nowMs } from './tiers';
import { decodeCacheValue, encodeCacheValue } from './value-codec';

/** The slice of Bun's Redis client this tier uses. Narrow on purpose: easy to fake in tests. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  send(command: string, args: string[]): Promise<unknown>;
}

export interface RedisTierOptions {
  /** Key namespace, so two apps can share one Redis without colliding. Default `x`. */
  readonly prefix?: string;
  /**
   * The build the VALUES belong to, so two builds sharing one Redis never read each other's payloads.
   * Defaults to `APP_VERSION` and the id the boot resolved (`BUILD_ID`, else the manifest's hash),
   * whichever there are. Pass `null` to opt out. The tag buckets are every build's (`namespaceFor`).
   */
  readonly buildId?: string | null;
  readonly defaultTtlMs?: number;
  /**
   * Injected in tests and for a second server; production takes `redisClient()` from
   * `@ultimat3/core/redis` (`REDIS_URL`, else `VALKEY_URL`; the CLI boot hands in a lazy one). A client handed in keeps its own reconnect behaviour and
   * still gets the deadline.
   */
  readonly client?: RedisLike;
  /**
   * How long one value-path command may take, in ms. Default `DEFAULT_REDIS_COMMAND_TIMEOUT_MS`
   * (150). A miss is `X_CACHE_DRIVER_UNAVAILABLE` as a `cache.tier_failure` event, read as a cache miss,
   * and parks the value path for `REDIS_PARK_MS`. A bust has its own, longer, unparked deadline.
   */
  readonly commandTimeoutMs?: number;
  /** Injected so a test fires the deadline instead of waiting for it. */
  readonly timer?: DeadlineTimer;
  /** Turns `PTTL`'s remaining life into the absolute `expiresAt` a hit reports. */
  readonly clock?: Clock;
  /** TTL spread, in `[0, 1)`. Default `DEFAULT_TTL_JITTER_FRACTION`; `0` disables it. */
  readonly jitterFraction?: number;
  /** Injected so a jittered `PX` is deterministic; `() => 0` is the full lease. */
  readonly rng?: Rng;
  /**
   * The largest encoded value one `set` may write, in UTF-8 bytes. Default
   * `DEFAULT_REDIS_MAX_VALUE_BYTES` (1 MiB). Over it is `X_CACHE_TOO_LARGE`, as the LRU's
   * `maxBytes` is: a multi-megabyte value blocks the shared server for every replica.
   */
  readonly maxValueBytes?: number;
}

/** 1 MiB. A value past it costs the shared server more than the load it saves. */
export const DEFAULT_REDIS_MAX_VALUE_BYTES = 1_048_576;

const utf8 = new TextEncoder();

/** Refuse a value over the tier's budget. Cheap when it is far under: bytes <= 3 × UTF-16 length. */
function assertWithinBudget(key: string, text: string, maxBytes: number): void {
  if (text.length * 3 <= maxBytes) return;
  const bytes = utf8.encode(text).byteLength;
  if (bytes > maxBytes) throw new CacheTooLargeError({ key, bytes, maxBytes, tier: 'redis' });
}

/**
 * What every key of a tier starts with: `<prefix>:<segment>`, or `<prefix>` alone for `null`.
 *
 * The segment names no build. The tag buckets and the fence under it are shared by every build, so a
 * bust clears what each of them stored: scoped per build, a write on the new one left the old one's
 * copy, and a ROLLBACK inside the ttl served what was true before the deploy.
 *
 * It is `dev` because 33.2 wrote there with no `APP_VERSION` set, and no shipped image sets one: those
 * two releases bust, and roll back over, each other. With one, 33.2 wrote under `<prefix>:<APP_VERSION>`.
 * A pod of it clears that itself on hearing our broadcast; once the last is gone nothing does, so a
 * rollback inside the ttl deletes those keys first (`wiki/Upgrading.md`).
 *
 * The build is in the VALUE key (`valueKeyOf`). Rename `PostView.author` to `PostView.authorId` and
 * deploy: `JSON.parse` does not validate, and an old pod would hand `parsed.v as T` to a renderer
 * expecting `author`, an undefined author on every cached post for the length of the rolling deploy.
 */
export function namespaceFor(prefix: string, buildId: string | null | undefined): string {
  const resolved = buildId === undefined ? DEFAULT_APP_VERSION : buildId;
  return resolved === null || resolved === '' ? prefix : `${prefix}:${resolved}`;
}

/**
 * Both names a deploy has, for either alone would miss one: an image stamps `BUILD_ID` only, and an
 * operator who restored the database sets a new `APP_VERSION` on the same image to leave what the
 * cache holds behind (`docs/ops/06-runbooks.md`).
 */
const currentBuild = (): string => {
  const named = [appVersion(), installedBuildId()].filter((id) => id !== DEFAULT_APP_VERSION);
  return named.length === 0 ? DEFAULT_APP_VERSION : named.join('+');
};

interface StoredEntry {
  readonly v: unknown;
  readonly t: readonly string[];
  /**
   * The generations it was built under (`Generations`), by key: `t` does not say which, since
   * `parseTag` reads `shop:post` as a row of `shop`. A release before 33.5 wrote none, and reads past it;
   * its entries are misses here where they carry a tag.
   */
  readonly g?: Readonly<Record<string, string | null>>;
}

/**
 * What `PTTL` said about a key the `GET` beside it just answered for. `-1` and `-2` are sentinels,
 * not durations — and they mean different things here: `-1` is a key with no lease (one written
 * outside this tier), `-2` is no key at all, which for a value the `GET` returned means it expired
 * BETWEEN the two commands. A driver may hand either back as a string, so the parse is `Number`.
 */
type Expiry = 'reaped' | { readonly expiresAt?: number };

/** `now` is when the reply came: what is waited for after it is time off the lease. */
function expiryFrom(reply: unknown, now: number): Expiry {
  const pttl = Number(reply);
  if (pttl === -2) return 'reaped';
  return Number.isFinite(pttl) && pttl > 0 ? { expiresAt: now + pttl } : {};
}

/** What a value key holds, or `undefined` for a poisoned one: a miss, never a 500. Redis reaps it. */
function storedEntry(raw: string, key: string) {
  try {
    // `decodeCacheValue`, not `JSON.parse`: the LRU decodes with the same codec, so a `Date`
    // promoted out of here is a `Date` there too. Plain JSON written before the codec reads as-is.
    const { v, t, g } = decodeCacheValue(raw) as StoredEntry;
    const built: Generations = new Map(Object.entries(g ?? {}));
    return { value: v, tags: t.map(parseTag), built };
  } catch {
    logger.warn('cache.redis.corrupt-entry', { key });
    return undefined;
  }
}

/**
 * The first refusal, verbatim when it is one — `fanOut` renders `message` into `report.errors`, so
 * the operator sees which key the store refused rather than a count.
 *
 * The `fix:` is the call, not a command: there is no `x cache` in this build, and the retry is one
 * line of the app's own code. It is safe to repeat because every key the store refused to delete
 * is re-joined to the buckets the sweep took it out of (`rejoinBuckets`), and a refused `ZREM` left
 * its members where they were.
 */
function raiseSweepFailure(failures: readonly unknown[], attempted: number): never {
  const first = failures[0];
  if (first instanceof Error) throw first;
  throw new CacheDriverUnavailableError({
    driver: 'redis',
    cause: `redis refused ${String(failures.length)} command(s) of a bust over ${String(attempted)} value keys`,
    fix: "await invalidateTags(tags) again once redis answers — from '@ultimat3/cache', with the same tags; every key it could not delete was put back in its buckets, so the retry reaches it",
  });
}

/** The tiers `redisTier` built with no `client`: the ones core's `redisClient()` will dial for. */
const onDefaultClient = new WeakSet<CacheTier>();

/**
 * Whether `tier` is a `redisTier` left to core's default client, which reads `REDIS_URL`, then
 * `VALKEY_URL`, then the local server. A tier's options are closed over, so the boot asks here: a
 * rung it did not build still owes an operator a word when no URL is set (`runtime-cache.ts`).
 */
export const usesDefaultRedisClient = (tier: CacheTier): boolean => onDefaultClient.has(tier);

export function redisTier(options: RedisTierOptions = {}): CacheTier {
  const { buildId } = options;
  const unversioned = buildId === null || buildId === '';
  const ns = namespaceFor(options.prefix ?? 'x', unversioned ? null : undefined);
  const defaultTtlMs = assertFiniteDurationMs(
    'redis',
    'defaultTtlMs',
    options.defaultTtlMs ?? 300_000,
  );
  const clock = options.clock ?? systemClock;
  const maxValueBytes = assertFiniteCapacity(
    'redis',
    'maxValueBytes',
    options.maxValueBytes ?? DEFAULT_REDIS_MAX_VALUE_BYTES,
  );
  if (options.jitterFraction !== undefined) {
    assertJitterFraction('redis', options.jitterFraction);
  }
  const jitter: TtlJitter = {
    ...(options.jitterFraction === undefined ? {} : { jitterFraction: options.jitterFraction }),
    ...(options.rng === undefined ? {} : { rng: options.rng }),
  };
  const commandTimeoutMs = assertFiniteDurationMs(
    'redis',
    'commandTimeoutMs',
    options.commandTimeoutMs ?? DEFAULT_REDIS_COMMAND_TIMEOUT_MS,
  );
  // Built at the first command, never at construction: a tier selected in config dials nothing
  // until it is used.
  let bounded: DeadlinedRedis | undefined;
  const views = (): DeadlinedRedis => {
    bounded ??= withinDeadline(options.client ?? redisClient(), {
      commandTimeoutMs,
      clock,
      ...(options.timer === undefined ? {} : { timer: options.timer }),
    });
    return bounded;
  };
  // A read, a fill and a fence sample: parked after a missed deadline, so a stalled store costs
  // one deadline per `REDIS_PARK_MS`, not five per read.
  const conn = (): RedisLike => views().value;
  // A bust skips the park: skipped for a stall, it leaves stale rows serving until TTL.
  const bustConn = (): RedisLike => views().bust;

  const { writeBucketsFor, bustBucketsFor, sweepBucketsFor, collectionBucketOf } = bucketLayout(ns);
  // Asked per key: `runtime.ts` builds its tier before the boot has resolved the build.
  const valueKey = (key: string): string =>
    valueKeyOf(ns, unversioned ? null : (buildId ?? currentBuild()), key);

  const tier: CacheTier = {
    name: 'redis',

    /**
     * The value AND what is left of its lease. `set` always applies a finite `EX`, so an entry
     * read back without its remaining life is an entry the stack can only promote on the
     * CALLER's ttl — re-leasing a row one second from expiry for a fresh five minutes into the
     * LRU on every read, which is a hot key that never goes stale enough to be refetched.
     *
     * `PTTL` rather than an `expiresAt` written into the payload: the server owns the clock, so
     * this survives skew between the node that wrote and the node that reads, and no stored
     * shape changes under a running deployment. Issued alongside the `GET` rather than after
     * it — Bun pipelines them, so the expiry costs no extra round trip, and nor do the generations of
     * the tags the reader declares. Those are a guess at the entry's own, which alone decide whether
     * it `stands` (`since`): what the guess missed is asked once the entry is read.
     */
    async get<T>(key: string, tags: readonly CacheTag[] = []): Promise<CacheEntry<T> | undefined> {
      const stored = valueKey(key);
      const [raw, expiry, asked] = await Promise.all([
        conn().get(stored),
        conn()
          .send('PTTL', [stored])
          .then((reply) => expiryFrom(reply, nowMs(clock))),
        readGenerations(conn(), watchedBy(ns, tags)),
      ]);
      if (raw === null) return undefined;
      // Expired between the two commands. Reported as a hit it would be a hit with no `expiresAt`,
      // which the stack promotes into the LRU on the CALLER's ttl — a row one millisecond from
      // death handed a fresh five minutes, one tier closer to the request.
      if (expiry === 'reaped') return undefined;
      const entry = storedEntry(raw, key);
      if (entry === undefined) return undefined;
      if (entry.built.size === 0 && entry.tags.length > 0) return undefined;
      if ((await since(conn(), entry.built, asked)) !== 'stands') return undefined;
      return { value: entry.value as T, tags: entry.tags, ...expiry };
    },

    /**
     * The value key gets a lease, and every bucket it joins is pruned and re-leased
     * (`joinBuckets`).
     *
     * The buckets are joined FIRST and the membership is re-checked LAST, because this write and
     * a bust of the same tag are two clients with no lock between them. Writing the value first
     * left a window where the bust's read found an empty bucket and the value it should have
     * cleared survived its own invalidation for the full TTL. Joining first moves the window
     * somewhere observable: `invalidateTags` removes a member only when it deleted that member's
     * value key, so a membership gone by the time the `SET` lands means this write was busted
     * while it was in the air — and the value goes with it, because a row nothing can reach by
     * tag is one no later bust can clear either.
     *
     * The entry keeps the generations its `fence` sampled before the load, so a reader can tell that
     * a bust came after (`get`); one that could not sample leaves it a miss. Only with no fence is the
     * value the caller's word as of now.
     */
    async set<T>(
      key: string,
      value: T,
      setOptions?: CacheSetOptions,
      fence?: TierFence,
    ): Promise<void> {
      // Its own from here: the write waits on the wire, and its caller may change theirs meanwhile.
      const tags = heldTags(setOptions?.tags);
      const ttlMs = assertTtl(key, setOptions?.ttlMs ?? defaultTtlMs, 'redis', jitter);
      const watched = watchedBy(ns, tags);
      const sampled =
        fence === undefined ? await openGenerations(conn(), watched) : sampledBy(fence);
      const payload: StoredEntry = {
        v: value,
        t: tags.map(serializeTag),
        ...(watched.length === 0 ? {} : { g: Object.fromEntries(builtUnder(sampled, watched)) }),
      };
      // Before any bucket is joined: an unencodable or oversized value is refused with nothing
      // left behind.
      const text = encodeCacheValue(payload, { key, tier: 'redis' });
      assertWithinBudget(key, text, maxValueBytes);
      const stored = valueKey(key);
      // Deduped: two tags of one entity share the entity index, and joining it twice is a round
      // trip that changes nothing.
      const buckets = [...new Set(tags.flatMap(writeBucketsFor))];
      await Promise.all([
        joinBuckets(conn(), buckets, stored, nowMs(clock), ttlMs),
        keepGenerations(conn(), watched, ttlMs),
      ]);
      // `PX`, not `EX`: the value's lease is spent in the milliseconds it was validated and
      // jittered in. A whole-second `EX` honoured a 1,001ms lease as 2s — rounding toward
      // staleness, and a disagreement with the LRU tier about when the same entry dies.
      await conn().send('SET', [stored, text, 'PX', String(Math.ceil(ttlMs))]);
      if (buckets.length === 0) return;
      if (await lostMembership(conn(), buckets, stored)) await conn().send('DEL', [stored]);
    },

    async del(key: string): Promise<void> {
      await conn().send('DEL', [valueKey(key)]);
    },

    /** The fleet-wide half of the fill fence: generations other replicas' busts move. */
    fence: (scope: FenceScope) => sampleGenerations(conn(), ns, scope),

    /** The namespace a bust sweeps, every build's copy with it. */
    scope: ns,

    /**
     * Read every bucket the tags match, a page per round trip and the buckets concurrently; `ZREM`
     * what they held; THEN `UNLINK` it, one key per command; and re-join any member whose value
     * the store refused to delete. Every command names one key, so a bust is slot-local on Redis
     * Cluster whatever tags it carries.
     *
     * Sweep before delete, never after: another replica's fill can land between the two. After a
     * delete, its `ZADD` re-joins a member the later sweep then removes — a live value no tag
     * reaches, missed by every later bust and stale for the whole TTL. Before it, the fill's
     * membership either lands after the sweep (and survives, reachable) or before it, where its
     * own `ZSCORE` re-check finds it gone and deletes the value (`set`).
     */
    async invalidateTags(tags: readonly CacheTag[]): Promise<TierInvalidation> {
      const claimed = new Set<string>();
      const perTag: { read: string[]; sweep: string[] }[] = [];
      for (const owned of tags) {
        // A bucket already claimed by an earlier tag is not read twice: a collection tag and one
        // of its rows overlap.
        const read = bustBucketsFor(owned).filter((bucket) => !claimed.has(bucket));
        for (const bucket of read) claimed.add(bucket);
        if (read.length > 0) perTag.push({ read, sweep: sweepBucketsFor(owned) });
      }
      if (perTag.length === 0) return { tier: 'redis', keys: [] };
      // Before the buckets are read, and awaited: see `bumpGenerations` for why the order is the
      // guarantee. A refusal here rejects the bust into `report.errors` with nothing deleted, so
      // the retry it asks for repeats the whole thing.
      await bumpGenerations(bustConn(), ns, tags);
      const buckets = [...claimed];
      const pages = await Promise.all(buckets.map((bucket) => readBucket(bustConn(), bucket)));
      const held = new Map(buckets.map((bucket, i) => [bucket, pages[i] ?? new Map()]));
      // A member may sit in two buckets; deleting it twice is harmless but reporting it twice
      // makes the `/_x` panel overstate what cleared. Its highest score is the one it re-joins at.
      const scores = new Map<string, string>();
      for (const page of pages) {
        for (const [member, score] of page) {
          const seen = scores.get(member);
          if (seen === undefined || Number(score) > Number(seen)) scores.set(member, score);
        }
      }
      const members = [...scores.keys()];

      const gone = new Map<string, Set<string>>();
      for (const { read, sweep } of perTag) {
        const found = read.flatMap((bucket) => [...(held.get(bucket)?.keys() ?? [])]);
        if (found.length === 0) continue;
        for (const bucket of sweep) {
          const into = gone.get(bucket) ?? new Set<string>();
          for (const member of found) into.add(member);
          gone.set(bucket, into);
        }
      }
      const swept = await sweepBuckets(bustConn(), gone);
      const { deleted, failures } = await unlinkAll(bustConn(), members);

      // A member the store refused to delete goes back into the buckets it left, so the retry
      // `report.errors` asks for still finds it. A bucket this bust READ gets back only what it
      // held — a row in its collection's bucket would die with every other row's bust. One it only
      // swept is unknown, so it gets the member back: the entity index holds every write's member
      // by construction, and an extra member there costs a miss, where a missing one serves stale.
      // The one other unread bucket is a collection bust's collection-tag bucket: a row-only
      // member put there dies with every later row bust, so the value's own tags decide.
      const survivors = new Map([...scores].filter(([member]) => !deleted.has(member)));
      const unreadTag = new Map(
        tags
          .filter((owned) => owned.id === undefined)
          .map((owned) => [collectionBucketOf(owned.entity), serializeTag(owned)] as const),
      );
      const left = new Map<string, ReadonlySet<string>>();
      for (const [bucket, out] of swept.removed) {
        const read = held.get(bucket);
        const back = [...out].filter((m) => survivors.has(m) && (read?.has(m) ?? true));
        const tag = read === undefined ? unreadTag.get(bucket) : undefined;
        left.set(
          bucket,
          tag === undefined ? new Set(back) : await writtenUnder(bustConn(), new Set(back), tag),
        );
      }
      const lost = await rejoinBuckets(bustConn(), left, survivors, nowMs(clock));
      const refused = [...failures, ...swept.failures, ...lost];
      if (refused.length > 0) raiseSweepFailure(refused, members.length);
      // One key per name: the copies two builds hold of it are one thing that was cleared.
      return { tier: 'redis', keys: [...new Set([...deleted].map((key) => nameOf(ns, key)))] };
    },
  };
  if (options.client === undefined) onDefaultClient.add(tier);
  return tier;
}
