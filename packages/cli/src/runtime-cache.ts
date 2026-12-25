// Which cache tiers this process reads through, and the hop that tells the other replicas what
// it just dropped.
//
// The ladder is exactly what `cache.tiers` names: a rung the config lists is built or the boot
// refuses, and a rung it does not list is never built — this file used to register memo and lru
// unconditionally, redis on `REDIS_URL` and cdn on any real purge driver, so the key was declared,
// validated at boot, documented, and read by nothing.

import type {
  CacheTier,
  InvalidationBus,
  InvalidationSubscription,
  PurgeDriver,
  RedisLike,
} from '@ultimat3/cache';
import {
  CacheDriverUnavailableError,
  cdnTier,
  flushProcessTiers,
  isNoopPurgeDriver,
  lruTier,
  memoTier,
  purgeEdgeAgain,
  receiveInvalidationBroadcast,
  redisTier,
  registerInvalidationBroadcast,
  registerTier,
  resetTiers,
  usesDefaultRedisClient,
} from '@ultimat3/cache';
import type { AppConfig, CacheTierName } from '@ultimat3/core';
import {
  backoffDelay,
  defineConfig,
  failureStreak,
  finiteCount,
  isOutageMilestone,
  logger,
  renderThrowable,
} from '@ultimat3/core';
import { redisClient, redisUrlSource } from '@ultimat3/core/redis';
import type { Transport } from '@ultimat3/realtime/server';
import type { Env } from './runtime-bindings';
import { logCacheBus, selectCacheBus } from './runtime-cache-bus';
import { decodeBustFrame, encodeBustFrame, isFlushAll } from './runtime-cache-frame';
import { defaultTtlOf } from './runtime-cache-ttl';

/**
 * The subject every replica of every app publishes tag invalidations on. One subject and not one
 * per app: a transport is already namespaced by the bus an operator pointed the deployment at,
 * and a second namespace here would be a knob whose only correct value is the default.
 */
export const CACHE_INVALIDATE_SUBJECT = 'x.cache.invalidate';

/**
 * "Drop everything you hold in process", on the same subject. An object, where a bust is an array
 * of wire tags: a replica from before this marker existed parses it, finds no array and ignores
 * it — its entries wait for their TTL, which is what a lost bust always cost it.
 */
export const CACHE_FLUSH_ALL = '{"flush":"all"}';

/**
 * How many refused wire tags a process keeps for the bus's return. A bound, not a queue: past it
 * the set is dropped and ONE flush-all is owed instead, so memory does not grow with the outage.
 */
export const MAX_DEFERRED_TAGS = 1_024;

export interface CacheTiersOptions {
  readonly env: Env;
  /** Already resolved by the boot — a `cdn` rung is built against a real edge or not at all. */
  readonly purge: PurgeDriver;
  readonly transport: Transport;
  /**
   * `config.cache.tiers`, verbatim. REQUIRED, and that is the enforcement (axiom 3): a boot that
   * has not read the app's declaration cannot call this function at all — it is a type error, not
   * a convention to remember. `cacheTiersOf` is what a boot holding the loaded config calls for it.
   */
  readonly tiers: readonly CacheTierName[];
  /**
   * `config.cache.defaultTtlMs`: the lease of a value set with no `ttlMs`, on the `lru` and `redis`
   * rungs the boot builds. Omitted, each rung keeps its own default. A supplied rung keeps whatever
   * it was built with: the replacement is the whole rung.
   */
  readonly defaultTtlMs?: number | undefined;
  /**
   * `runtime.ts`'s `cacheTiers`: each replaces the rung of its own `name`, and it is the ONE way
   * to set a rung's limits (`lruTier({ maxBytes })`, `redisTier({ maxValueBytes, jitterFraction })`):
   * `buildTier` passes none but `defaultTtlMs`, and a config key would be a second spelling of
   * this replacement. A
   * supplied `redis` tier holding its own `client` needs no `REDIS_URL`; one without is
   * `warnDefaultRedis`'s. A supplied tier `tiers` does not name is logged (`cache.tier.unnamed`) and
   * never registered: the declaration decides the ladder.
   */
  readonly supplied?: readonly CacheTier[] | undefined;
  /** The wait before re-subscribing after `attempt` failures (1-based). Injected by a test. */
  readonly subscribeRetryMs?: ((attempt: number) => number) | undefined;
  /**
   * How that wait is slept. Default `Bun.sleep`; a test hands one that resolves when it turns the
   * loop, so a retry is counted rather than timed.
   */
  readonly subscribeRetryWait?: ((ms: number) => Promise<unknown>) | undefined;
  /**
   * How long the boot subscribe may be refused before a refusal is worth a warning. Default
   * `FIRST_DIAL_GRACE_MS`; a test of an OUTAGE passes 0.
   */
  readonly firstDialGraceMs?: number | undefined;
  /** The monotonic clock that window is read on. Default `performance.now`; a test injects one. */
  readonly monotonicNow?: (() => number) | undefined;
  /** The client a `redis` rung reads, for the URL `env` names. Default core's `redisClient`. */
  readonly redisClient?: ((url: string) => RedisLike) | undefined;
  /**
   * The invalidation bus over Redis pub/sub, for the URL `env` names — used only when `transport`
   * is the in-process bus (`selectCacheBus`). Default `@ultimat3/cache`'s `redisPubSubAt`.
   */
  readonly redisPubSub?: ((url: string) => InvalidationBus) | undefined;
  /** `config.name`: the Redis invalidation channel's namespace (`selectCacheBus`). */
  readonly app?: string | undefined;
}

/**
 * The boot subscribe races the bus's FIRST dial, and loses it on almost every pod: in production
 * every pod warned on attempts 1–2 and was subscribed within 1.3 s — 345 lines in three weeks of
 * alerting noise. Refusals inside this window are not reported; a bus still refusing after it is
 * an outage and warns as before (attempt milestones, then `recovered` at info). 10 s is several
 * times the slowest first dial measured, and far under any window in which a missed peer bust
 * matters: the process is flushed (`flushDeaf`) when the subscribe lands either way.
 */
export const FIRST_DIAL_GRACE_MS = 10_000;

/** 1 s doubling to 30 s, full jitter: a bus that is down is retried without a fleet in lockstep. */
const defaultSubscribeRetryMs = (attempt: number): number =>
  backoffDelay({ attempt, base: 1_000, max: 30_000, jitter: 'full' });

/**
 * The rungs an app that declares none gets — ASKED of `defineConfig` rather than written out, for
 * two reasons that point the same way: `defaults()` is private to `@ultimat3/core`, and a second
 * literal list of rung names is a second vocabulary that `bun run render-modes` refuses (it caught
 * exactly that here). One source, so the default cannot drift into a second ladder.
 */
export const DEFAULT_CACHE_TIERS: readonly CacheTierName[] = defineConfig({
  name: 'cache-defaults',
}).cache.tiers;

/** `cache.tiers` out of the config `startServices` loads once; the defaults for a root with none. */
export const cacheTiersOf = (config: AppConfig | undefined): readonly CacheTierName[] =>
  config?.cache.tiers ?? DEFAULT_CACHE_TIERS;

/**
 * The client for `url`, built at its first command, never at selection: `redisTier` dials nothing
 * until it is read, and handing it a built client would dial at boot. `client` is memoised per URL
 * (core's `redisClient`), so asking it per command is one lookup.
 */
const lazyRedis = (url: string, client: (url: string) => RedisLike): RedisLike => ({
  get: (key) => client(url).get(key),
  set: (key, value) => client(url).set(key, value),
  send: (command, args) => client(url).send(command, args),
});

/** The boot's default lease, or nothing so the rung keeps its own. */
const ttlOf = (options: CacheTiersOptions): { defaultTtlMs?: number } =>
  defaultTtlOf(options.defaultTtlMs);

/**
 * One rung, or a refusal. A process that cannot build what it was configured to build must not
 * start — `assertRateLimitScope`'s rule (`@ultimat3/http`), applied to the ladder: a fleet reading
 * a per-process cache while `cache.tiers` declares a shared one is a stale-and-slow deployment
 * that looks like a performance problem for a week.
 *
 * `X_CACHE_DRIVER_UNAVAILABLE` is BORROWED from `@ultimat3/cache` rather than twinned: "this tier
 * cannot be built here" is what that code already means, and its shipped `fix:` is this one. The
 * precedent is `runtime-assets.ts` throwing `@ultimat3/pwa`'s `PwaIconMissingError`.
 */
function buildTier(name: CacheTierName, options: CacheTiersOptions): CacheTier {
  switch (name) {
    case 'request-memo':
      return memoTier();
    case 'lru':
      return lruTier(ttlOf(options));
    case 'redis': {
      // `REDIS_URL` then `VALKEY_URL`, out of the boot's env: core's own order (`redisUrlSource`),
      // so the URL checked here is the URL the client dials.
      const source = redisUrlSource(options.env);
      if (source === undefined) {
        throw new CacheDriverUnavailableError({
          driver: 'redis',
          cause:
            'cache.tiers names it and REDIS_URL (or VALKEY_URL) is unset, so this process would read a per-process ladder while the config declares a shared one',
          fix: 'REDIS_URL=redis://localhost:6379   # in .env — or drop the redis tier from cache.tiers in app.config.ts',
        });
      }
      return redisTier({
        client: lazyRedis(source.url, options.redisClient ?? redisClient),
        ...ttlOf(options),
      });
    }
    case 'cdn':
      // A noop tier would put a `cdn` line in every invalidation report claiming keys an edge that
      // does not exist had accepted — and the `/_x` cache panel renders those reports, so the lie
      // would be the thing an agent reads.
      if (isNoopPurgeDriver(options.purge)) {
        throw new CacheDriverUnavailableError({
          driver: 'cdn',
          cause:
            'cache.tiers names it and no CDN credential is set, so every invalidation report would claim keys an edge that does not exist had accepted',
          fix: "FASTLY_API_TOKEN='<token>' FASTLY_SERVICE_ID='<service id>'   # in .env — or CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID, or drop the cdn tier from cache.tiers in app.config.ts",
        });
      }
      return cdnTier({ purge: options.purge });
  }
}

/**
 * The one case where the declaration and the environment disagree and the boot still proceeds: a
 * credential is set for a rung `cache.tiers` does not name. The config wins — it is the
 * declaration, an env var is deployment detail — but silently paying for a Redis or an edge
 * nothing reads is the same class of surprise the refusals above exist for, so it is said out loud.
 */
function warnUnnamed(options: CacheTiersOptions): void {
  const named = new Set(options.tiers);
  for (const tier of options.supplied ?? []) {
    if (!named.has(tier.name))
      logger.warn('cache.tier.unnamed', { tier: tier.name, source: 'runtime.ts' });
  }
  const redis = redisUrlSource(options.env);
  if (!named.has('redis') && redis !== undefined) {
    logger.warn('cache.tier.unnamed', { tier: 'redis', source: redis.key });
  }
  if (!named.has('cdn') && !isNoopPurgeDriver(options.purge)) {
    logger.warn('cache.tier.unnamed', { tier: 'cdn', source: options.purge.name });
  }
}

/**
 * A `redisTier({ maxValueBytes })` with no `client`, and no URL in the boot's env. `buildTier` refuses
 * that state, but only for the rung it builds: this one is the app's, and its default client dials
 * the local server, which may be what a single-box deployment means. So it boots, and says so —
 * tuning a limit must not quietly cost the operator the signal that the URL is missing.
 */
function warnDefaultRedis(built: readonly CacheTier[], env: Env): void {
  const onDefault = built.some((tier) => usesDefaultRedisClient(tier));
  if (!onDefault || redisUrlSource(env) !== undefined) return;
  logger.warn('cache.tier.default-redis', {
    tier: 'redis',
    source: 'runtime.ts',
    expected: 'REDIS_URL or VALKEY_URL',
  });
}

/**
 * Register the tiers the app declared, wire both halves of cross-instance invalidation, and return
 * the release.
 *
 * The outbound half publishes the wire tags this process just dropped; the inbound half applies
 * another instance's. A message this process published is delivered back to it on every real bus
 * and is applied again — deliberately, with no node-id filter — to the tiers this process OWNS
 * (the in-process rungs): there, dropping an already-dropped key is idempotent and free, while a
 * dedup table is state that can be wrong. A SHARED rung is not free: the frame names the scope
 * (Redis namespace, every build's) the sender's bust cleared, and a receiver skips its shared rung
 * only for that same scope — a 33.2 pod with an `APP_VERSION` of its own, or an older pod's frame
 * naming none, still busts it (`runtime-cache-frame.ts`). Re-emit is impossible by
 * construction, not by a flag: `receiveInvalidationBroadcast` is the only entry point that
 * suppresses it, and `emit` is not a public parameter.
 */
export function startCacheTiers(options: CacheTiersOptions): () => Promise<void> {
  // Every option checked before anything is registered: a refusal after `registerTier` or
  // `registerInvalidationBroadcast` would leave process-global state installed with no release.
  const graceMs = finiteCount(
    'startCacheTiers',
    'firstDialGraceMs',
    options.firstDialGraceMs ?? FIRST_DIAL_GRACE_MS,
  );
  // Whatever the ladder builds: the key is wrong in `app.config.ts`, and is named as that key.
  defaultTtlOf(options.defaultTtlMs);
  // Built before ANY of them is registered: a refusal halfway through a list would leave the
  // process-global registry holding the rungs that came first, with no release returned to drop
  // them. Registration order does not decide read order — `sortTiers` does, by `CACHE_TIERS`.
  // Nothing installs a read tier beyond these, and that is the point: `invalidateTags` fans out to
  // registered tiers and to nothing else, so a read cache holding entries of its own was a
  // `cache:` query an action's `invalidates` could never bust.
  // A supplied rung is used as handed over; the last of one name wins, as `registerTier` would.
  const supplied = new Map((options.supplied ?? []).map((tier) => [tier.name, tier] as const));
  const built = options.tiers.map((name) => supplied.get(name) ?? buildTier(name, options));
  // NATS (or a supplied transport) when it crosses processes; Redis pub/sub when the transport is
  // the in-process bus and REDIS_URL is set; else in-process. One rule, one boot line. Selected
  // before any rung is registered: a misspelt `NATS_LEGACY_SUBJECTS` refuses here, and a refusal
  // after `registerTier` left the rungs installed with no release to drop them.
  const selected = selectCacheBus({
    env: options.env,
    transport: options.transport,
    redisPubSub: options.redisPubSub,
    app: options.app,
  });
  for (const tier of built) registerTier(tier);
  warnUnnamed(options);
  warnDefaultRedis(built, options.env);
  logCacheBus(selected);
  const bus = selected.bus;

  const send = (payload: string): Promise<void> => bus.publish(CACHE_INVALIDATE_SUBJECT, payload);
  // What the bus refused, kept for its return. A publish with no live connection is refused, not
  // buffered (`NatsTransport`), so without this a bust made during a two-second NATS restart
  // reached no peer at all. De-duplicated — a tag is a fact, not an event — and bounded.
  const deferred = new Set<string>();
  let flushOwed = false;
  const defer = (wireTags: readonly string[]): void => {
    if (flushOwed) return;
    for (const wire of wireTags) deferred.add(wire);
    if (deferred.size <= MAX_DEFERRED_TAGS) return;
    deferred.clear();
    flushOwed = true;
  };
  /**
   * One pass over what is owed. It is TAKEN before the publish and put back if the bus refuses, so
   * a bust refused while this publish is in flight is owed afresh rather than cleared by a success
   * that never carried it — and a flush-all sent before that bust cannot stand in for it.
   */
  const settleOnce = async (): Promise<void> => {
    if (flushOwed) {
      flushOwed = false;
      try {
        await send(CACHE_FLUSH_ALL);
      } catch (error) {
        deferred.clear();
        flushOwed = true;
        throw error;
      }
      return;
    }
    if (deferred.size === 0) return;
    // Named no scope: the batch spans busts whose shared rungs may have refused, so every peer
    // busts every rung — the cost of a missed skip is one load, of a wrong one a stale TTL.
    const batch = [...deferred];
    deferred.clear();
    try {
      await send(JSON.stringify(batch));
    } catch (error) {
      defer(batch);
      throw error;
    }
    // The edge AGAIN, now that the peers are finally being told. It was purged when the bust ran,
    // but every peer still held its copy then, and each request one of them answered since handed
    // the edge the old page back — with no purge left to come. (Each peer purges after its own
    // delete too; this is the sender's half, and does not depend on hearing its own publish.)
    await purgeEdgeAgain(batch);
  };
  // A flapping bus refuses the settle of every reconnect: one line per cause, one when it lands.
  const settleFailures = failureStreak({
    event: 'cache.broadcast.deferred-failed',
    recoveredEvent: 'cache.broadcast.deferred-recovered',
    level: 'warn',
  });
  // ONE settle at a time. It is asked for by every reconnect and after every accepted publish,
  // and two that overlapped both published the same batch (and the same flush-all). A call that
  // arrives mid-run asks for one more pass instead, which finds whatever the run did not carry.
  // The outcome is reported HERE, once per run: a joiner that reported it too counted one refused
  // settle once per reconnect that joined it. Never rejects — what is unpublished stays owed.
  let settling: Promise<void> | undefined;
  let again = false;
  const settleQuietly = (): void => {
    if (settling !== undefined) {
      again = true;
      return;
    }
    settling = (async (): Promise<void> => {
      try {
        do {
          again = false;
          await settleOnce();
        } while (again);
        settleFailures.passed();
      } catch (error) {
        settleFailures.failed(error);
      } finally {
        again = false;
        settling = undefined;
      }
    })();
  };

  registerInvalidationBroadcast(async (wireTags, sender) => {
    try {
      await send(encodeBustFrame(wireTags, sender));
    } catch (error) {
      defer(wireTags);
      // Still thrown: the report must say the peers have not been told YET.
      throw error;
    }
    // The bus took this one, so it takes what an earlier publish could not — the case no
    // reconnect announces, a refusal with the connection up.
    if (flushOwed || deferred.size > 0) settleQuietly();
  });
  // Not awaited HERE: the boot must not block on a subscribe. The PROMISE is held rather than a
  // handle assigned inside a `.then`, because the release ran first whenever `stop()` beat the round
  // trip and the subscription that landed afterwards was live with nobody left holding it.
  // RETRIED until it lands or the release runs (s1-con #8): a refused boot subscribe used to be
  // logged once and never asked again, so the process missed every peer invalidation for its life.
  const released = Promise.withResolvers<undefined>();
  let stopped = false;
  let subscribed = false;
  /** Cuts the retry's wait short: the bus coming up is a better signal than a backoff. */
  let wake: () => void = () => undefined;
  const retryMs = options.subscribeRetryMs ?? defaultSubscribeRetryMs;
  const retryWait = options.subscribeRetryWait ?? ((ms: number) => Bun.sleep(ms));
  // This process heard no peer for a window nobody measured — since boot, or since the connection
  // dropped — so nothing it holds in its own heap is known fresh. One cold cache, never a stale one.
  const flushDeaf = (source: string): void => {
    void flushProcessTiers(source);
  };
  const now = options.monotonicNow ?? (() => performance.now());
  const bootedAt = now();
  /** Whether an operator has been told of this outage — what makes `recovered` worth a line. */
  let warned = false;
  const subscribing = (async (): Promise<InvalidationSubscription | undefined> => {
    for (let attempt = 1; !stopped; attempt += 1) {
      try {
        const subscription = await bus.subscribe(CACHE_INVALIDATE_SUBJECT, (payload: string) => {
          void applyBroadcast(payload);
        });
        subscribed = true;
        if (attempt > 1) {
          // The outage's one closing line, beside the thinned warnings it ends — and only then: a
          // first dial that landed inside its window had no outage to close.
          if (warned) {
            logger.info('cache.broadcast.subscribe-failed recovered', { after: attempt - 1 });
          }
          flushDeaf('cache.bus-subscribed');
        }
        return subscription;
      } catch (error) {
        // Attempts 1, 2, 4, 8, …: the dial's own thinning (`NatsTransport`), so an outage is not
        // one line per retry per pod for as long as it lasts.
        // Silent inside the first dial's window. Past it, the FIRST refusal warns whatever its
        // attempt number, then the milestones thin the rest.
        const inGrace = now() - bootedAt < graceMs;
        if (!inGrace && (!warned || isOutageMilestone(attempt))) {
          warned = true;
          logger.warn('cache.broadcast.subscribe-failed', {
            error: broadcastErrorText(error),
            attempt,
          });
        }
        const woken = Promise.withResolvers<undefined>();
        wake = (): void => woken.resolve(undefined);
        await Promise.race([retryWait(retryMs(attempt)), released.promise, woken.promise]);
      }
    }
    return undefined;
  })();
  // The bus is (back) up. The subscription came back with the connection, so from here this
  // process hears again: drop what it held while deaf, and say what it could not say.
  const offReconnect = bus.onReconnect(() => {
    wake();
    if (subscribed) flushDeaf('cache.bus-reconnect');
    settleQuietly();
  });

  // `resetTiers()` drops the registry AND the broadcast in one call: this boot is the only thing
  // that registers either, and a tier left behind would purge for a process that has stopped.
  return async () => {
    stopped = true;
    offReconnect();
    released.resolve(undefined);
    (await subscribing)?.unsubscribe();
    resetTiers();
    await selected.release();
  };
}

/**
 * `renderThrowable`, never `instanceof Error` + `.message`. Both run on a value this process did
 * not build — a `Proxy` traps `getPrototypeOf` and a `message` getter can raise — and a throw here
 * is inside the handler whose whole job is to keep the subscriber loop alive: losing it ends
 * cross-instance cache invalidation for the process, quietly, which is the failure the loop's own
 * `try` exists to prevent. The old form also answered `'unknown error'` for every non-`Error`
 * throw, so a driver rejecting with a string reported nothing at all.
 */
export const broadcastErrorText = (error: unknown): string => renderThrowable(error);

/**
 * A peer's wire tags, applied here. Never throws: a malformed frame or an undeclared tag must not
 * kill the subscriber loop, because that would silently end cross-instance invalidation for the
 * whole process — the exact failure this hop exists to prevent, arriving quietly.
 */
async function applyBroadcast(payload: string): Promise<void> {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (isFlushAll(parsed)) {
      await flushProcessTiers('cache.broadcast');
      return;
    }
    if (!Array.isArray(parsed)) return;
    const { wire, sender } = decodeBustFrame(parsed);
    if (wire.length > 0) await receiveInvalidationBroadcast(wire, sender);
  } catch (error) {
    logger.warn('cache.broadcast.apply-failed', { error: broadcastErrorText(error) });
  }
}
