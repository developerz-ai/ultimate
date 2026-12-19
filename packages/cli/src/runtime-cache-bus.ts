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

/** How many refused bare copies a process keeps owing before one flush-all stands for them. */
const MAX_OWED_BARE = 1_024;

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

/**
 * The cache bus over Redis pub/sub, scoped by app. With `legacy` on (the 32.x rolling-deploy
 * bridge, `NATS_LEGACY_SUBJECTS`): each bust also goes out on the bare channel, MARKED with this
 * app, for a replica from before the namespace; each subscription also hears the bare channel and
 * keeps only an UNMARKED frame — an old replica's, which no scoped copy duplicates. A marked one is
 * dropped whoever sent it: its own app heard the scoped copy. A bare copy Redis refuses is owed
 * on its own and sent on the next publish or reconnect: never the scoped one again.
 */
export function scopedRedisBus(
  bus: InvalidationBus,
  namespace: string,
  legacy: boolean,
): InvalidationBus {
  // Bare copies Redis refused, oldest first, keyed by channel and frame: owed to the old replicas
  // on their own, since the scoped copy landed and the caller defers nothing.
  const owed = new Map<string, { readonly channel: string; readonly frame: string }>();
  const owe = (channel: string, frame: string): void => {
    owed.set(`${channel}\n${frame}`, { channel, frame });
    if (owed.size <= MAX_OWED_BARE) return;
    // A bound, not a queue: past it, one marked flush-all stands for every bust it dropped.
    owed.clear();
    const flush = marked(JSON.stringify({ flush: 'all' }), namespace) ?? '';
    owed.set(`${channel}\n${flush}`, { channel, frame: flush });
  };
  // Taken before it is sent, so two overlapping drains never send one frame twice. Never rejects.
  const drain = async (): Promise<void> => {
    const batch = [...owed.values()];
    owed.clear();
    for (const [at, { channel, frame }] of batch.entries()) {
      try {
        await bus.publish(channel, frame);
      } catch (error) {
        logger.warn('cache.broadcast.legacy-publish-failed', {
          channel,
          error: renderThrowable(error),
        });
        // Put back in order, ahead of anything owed meanwhile.
        const rest = [...batch.slice(at), ...owed.values()];
        owed.clear();
        for (const left of rest) owe(left.channel, left.frame);
        return;
      }
    }
  };
  const offReconnect = legacy ? bus.onReconnect(() => void drain()) : () => undefined;
  return {
    name: bus.name,
    async publish(subject, payload) {
      await bus.publish(scopedSubject(namespace, subject), payload);
      const bare = legacy ? marked(payload, namespace) : undefined;
      if (bare === undefined) return;
      // Never the caller's rejection: the scoped copy landed, and a deferred bust would be sent
      // again to the replicas that already dropped it. Owed, after anything owed before it.
      owe(subject, bare);
      await drain();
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
