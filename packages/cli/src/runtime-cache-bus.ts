// Which bus carries this process's cache invalidations to the other replicas — one rule, said once
// at boot. The fanout transport when it reaches other processes (NATS, or one `runtime.ts`
// supplied); Redis pub/sub when the transport is the in-process bus and `REDIS_URL` is set (rung
// 1: roles split, Redis, no NATS); else the in-process bus, which reaches this replica only.
//
// The Redis channel is scoped by the app (`x.app.<app>.<subject>`, realtime's one builder), so two
// apps on one Redis never bust each other once the bridge is off (`NATS_LEGACY_SUBJECTS=0`): while
// it is on, an unmarked bust from ANY app's pre-namespace replica is heard. NATS scopes its own.

import type { InvalidationBus, InvalidationSubscription } from '@ultimat3/cache';
import { redisPubSubAt } from '@ultimat3/cache';
import { logger, renderThrowable, serviceResource } from '@ultimat3/core';
import { redisUrlSource } from '@ultimat3/core/redis';
import type { Transport } from '@ultimat3/realtime/server';
import {
  busNamespace,
  InProcessTransport,
  legacySubjectsFromEnv,
  scopedSubject,
} from '@ultimat3/realtime/server';
import type { Env } from './runtime-bindings';

export interface CacheBusSelection {
  readonly bus: InvalidationBus;
  /** What the boot line says: `redis`, `nats`, `in-process`, or a supplied transport's name. */
  readonly label: string;
  /** The env key that chose Redis, or `transport` — never the URL. */
  readonly source: string;
  /** Closes a bus this selection built. The fanout transport is the boot's to close, not this. */
  release(): Promise<void>;
}

export interface SelectCacheBusInput {
  readonly env: Env;
  readonly transport: Transport;
  /** The Redis bus for a URL. Default `redisPubSubAt`; a test hands in one on its own server. */
  readonly redisPubSub?: ((url: string) => InvalidationBus) | undefined;
  /**
   * The app's `name` from `app.config.ts`: the Redis channel's namespace. Default the installed
   * service name, as the NATS transport's is — the boot passes the config's, which no per-role
   * `OTEL_SERVICE_NAME` can split.
   */
  readonly app?: string | undefined;
}

/**
 * Pure apart from the Redis bus it builds (which dials in the background). A transport that
 * already crosses processes always wins: a second hop beside NATS would deliver every bust twice
 * through two systems that can each be down on their own.
 */
export function selectCacheBus(input: SelectCacheBusInput): CacheBusSelection {
  const redis = redisUrlSource(input.env);
  if (input.transport instanceof InProcessTransport && redis !== undefined) {
    // Read before the dial: a misspelt switch refuses the boot rather than leaving a socket open.
    const legacy = legacySubjectsFromEnv(input.env);
    const namespace = busNamespace(input.app ?? serviceResource().serviceName);
    const raw = (input.redisPubSub ?? redisPubSubAt)(redis.url);
    const bus = scopedRedisBus(raw, namespace, legacy);
    return { bus, label: bus.name, source: redis.key, release: () => bus.close() };
  }
  return {
    bus: input.transport,
    label: input.transport.name,
    source: 'transport',
    release: async () => undefined,
  };
}

/** The boot's one line about the hop: a script may parse `bus=` (a fixed vocabulary). */
export function logCacheBus(selection: CacheBusSelection): void {
  logger.info('cache.broadcast', { bus: selection.label, source: selection.source });
}

/** The marker a bare (legacy) copy carries: one more element an old receiver skips. */
const APP_MARK = 'app';

/**
 * `payload` with `{ app }` added — an element of a bust array, a key of a flush-all object. A
 * receiver from before the namespace keeps a bust's strings and reads `flush === 'all'` alone, so
 * it reads the marked frame exactly as the unmarked one. Anything else cannot carry the mark, and
 * an unmarked bare copy is heard by every app's new replicas: `undefined`, and not bridged.
 */
function marked(payload: string, namespace: string): string | undefined {
  const parsed = parsedOrUndefined(payload);
  if (Array.isArray(parsed)) return JSON.stringify([...parsed, { [APP_MARK]: namespace }]);
  if (typeof parsed === 'object' && parsed !== null) {
    return JSON.stringify({ ...parsed, [APP_MARK]: namespace });
  }
  return undefined;
}

/** Whether a bare frame says whose it is: a marked one was published scoped too. */
function isMarked(payload: string): boolean {
  const parsed = parsedOrUndefined(payload);
  const mark = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && typeof Reflect.get(value, APP_MARK) === 'string';
  return Array.isArray(parsed) ? parsed.some(mark) : mark(parsed);
}

function parsedOrUndefined(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

/** How many bare copies a bus owes, the one in flight included, before a flush-all stands for them. */
const MAX_OWED_BARE = 1_024;

interface Owed {
  readonly channel: string;
  readonly frame: string;
  /** Bumped when the same frame is owed again: a send of the older copy does not settle it. */
  readonly generation: number;
}

interface BareDebt {
  /** Owe `frame` on `channel`, after everything owed before it, and wake the drain. */
  owe(channel: string, frame: string): void;
  /** Wake the drain: the bus is back, or a frame was owed. */
  wake(): void;
}

/**
 * The backlog and its drain. Single-flight: a wake while a pass runs sets `again`, so a reconnect
 * or a frame owed mid-pass is never lost to a pass that already looked. The frame in flight stays
 * in the backlog until Redis takes it, so it counts against the bound; a refusal leaves it there,
 * and the drain runs again on the next wake rather than spinning on a Redis that is down.
 */
function bareDebt(bus: InvalidationBus, flushAll: string): BareDebt {
  const owed = new Map<string, Owed>();
  let generation = 0;
  let running: Promise<void> | undefined;
  let again = false;

  const owe = (channel: string, frame: string): void => {
    const key = `${channel}\n${frame}`;
    // Moved to the back: owed again, it is sent after everything owed before it.
    owed.delete(key);
    generation += 1;
    owed.set(key, { channel, frame, generation });
    if (owed.size <= MAX_OWED_BARE) return;
    // A bound, not a queue: past it, one marked flush-all stands for every bust it dropped.
    owed.clear();
    generation += 1;
    owed.set(`${channel}\n${flushAll}`, { channel, frame: flushAll, generation });
  };

  /** One pass, oldest first, until the backlog is empty or Redis refuses. Never rejects. */
  const pass = async (): Promise<void> => {
    for (let head = owed.entries().next(); !head.done; head = owed.entries().next()) {
      const [key, entry] = head.value;
      try {
        await bus.publish(entry.channel, entry.frame);
      } catch (error) {
        logger.warn('cache.broadcast.legacy-publish-failed', {
          channel: entry.channel,
          error: renderThrowable(error),
        });
        return;
      }
      if (owed.get(key)?.generation === entry.generation) owed.delete(key);
    }
  };

  const wake = (): void => {
    if (running !== undefined) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        await pass();
      } while (again && owed.size > 0);
      running = undefined;
    })();
  };

  return {
    owe: (channel, frame) => {
      owe(channel, frame);
      wake();
    },
    wake,
  };
}

/**
 * The cache bus over Redis pub/sub, scoped by app. With `legacy` on (the 32.x rolling-deploy
 * bridge, `NATS_LEGACY_SUBJECTS`): each bust also goes out on the bare channel, MARKED with this
 * app, for a replica from before the namespace; each subscription also hears the bare channel and
 * keeps only an UNMARKED frame — an old replica's, which no scoped copy duplicates. A marked one is
 * dropped whoever sent it: its own app heard the scoped copy. The bare copy is owed to the bus's
 * one background drain (`bareDebt`): a refused one is sent again on the next publish or reconnect,
 * never the scoped one with it.
 */
export function scopedRedisBus(
  bus: InvalidationBus,
  namespace: string,
  legacy: boolean,
): InvalidationBus {
  const debt = bareDebt(bus, marked(JSON.stringify({ flush: 'all' }), namespace) ?? '');
  const offReconnect = legacy ? bus.onReconnect(() => debt.wake()) : () => undefined;
  return {
    name: bus.name,
    async publish(subject, payload) {
      await bus.publish(scopedSubject(namespace, subject), payload);
      const bare = legacy ? marked(payload, namespace) : undefined;
      // Owed, never awaited: the scoped copy landed, so the caller's latency and verdict are its
      // alone — a rejection here would defer a bust its own app already heard.
      if (bare !== undefined) debt.owe(subject, bare);
    },
    async subscribe(subject, handler): Promise<InvalidationSubscription> {
      const scoped = await bus.subscribe(scopedSubject(namespace, subject), handler);
      if (!legacy) return scoped;
      let bare: InvalidationSubscription;
      try {
        bare = await bus.subscribe(subject, (payload) => {
          if (!isMarked(payload)) handler(payload);
        });
      } catch (error) {
        scoped.unsubscribe();
        throw error;
      }
      return {
        unsubscribe: () => {
          scoped.unsubscribe();
          bare.unsubscribe();
        },
      };
    },
    onReconnect: (listener) => bus.onReconnect(listener),
    close: () => {
      offReconnect();
      return bus.close();
    },
  };
}
