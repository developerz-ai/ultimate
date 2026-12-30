// Single responsibility: the presence bucket's stream. It is created when the cluster has none, and
// its age limit is raised when that would end a key before the TTL the key was put with.
//
// `max_age` is a ceiling over EVERY message, whatever its own `Nats-TTL` (measured on nats-server
// 2.11.0, 2.12.12 and 2.15.3). Releases up to 33.4 made the bucket with the presence TTL there, 60 s
// at least, so a key put for a day was gone after a minute. A pod of such a release leaves a bucket
// it finds as it is, so old and new pods share the raised one; no key in it is lost by the update.
//
// Raised, never lifted: on 2.11.0 an update to `max_age: 0` stops the timer that ends expired keys.
//
// `STREAM.UPDATE` takes a whole config and compares nothing (server source, 2.11.0 to 2.15.3), so a
// pod that read the limit before another one's raise puts a lower one back. It is read again after
// each write here, and once more a little later by `nats-presence-bucket.ts`.

import { isUltimateError, logger, renderThrowable } from '@ultimat3/core';
import { TransportForbiddenError, TransportUnavailableError } from './errors';
import type { NatsClient } from './nats-client';
import {
  assertBucket,
  assertServerVersion,
  type JsError,
  jsRequest,
  kvStream,
} from './nats-jetstream';

const NS_PER_MS = 1_000_000;
const MINUTE_MS = 60_000;
/** A day and a minute: what a bucket has room for from the start. */
const BASE_CEILING_MS = 24 * 60 * MINUTE_MS + MINUTE_MS;

const STATUS_NOT_FOUND = 404;
/** `CREATE` for a name that exists with another config: a pod of another release made it just now. */
const STREAM_EXISTS = 10_058;

/** Per-message TTL is whole seconds, and must never expire before the logical one. */
export const KV_TTL_GRACE_SECONDS = 1;
export const kvTtlSeconds = (ttlMs: number): number =>
  Math.ceil(ttlMs / 1_000) + KV_TTL_GRACE_SECONDS;

/** Doubled from a day, so TTLs that creep upwards cost one update per doubling and not one each. */
const ceilingFor = (ttlMs: number): number => {
  const needed = kvTtlSeconds(ttlMs) * 1_000;
  let ceiling = BASE_CEILING_MS;
  while (ceiling < needed) ceiling *= 2;
  return ceiling;
};

/** Writes of one raise that another process undid before they were read back, and then no more. */
const RAISE_ROUNDS = 5;

/** Why the limit is still lower than it was asked to be. */
export interface KvBucketShort {
  /** The server says this user may not. Anything else may go through when asked again. */
  readonly forbidden: boolean;
  readonly why: string;
  readonly ageMs: number;
  readonly ceilingMs: number;
}

export interface KvBucketHold {
  /** The longest TTL the bucket keeps to its end. `Infinity`: it has no age limit of its own. */
  readonly coversMs: number;
  /** The limit was moved: a pod that read it before that may still write its own over it. */
  readonly raised: boolean;
  readonly short?: KvBucketShort | undefined;
}

const covers = (ageMs: number): number =>
  ageMs === 0 ? Number.POSITIVE_INFINITY : ageMs - KV_TTL_GRACE_SECONDS * 1_000;

type StreamConfig = Readonly<Record<string, unknown>>;

const ageOf = (config: StreamConfig): number => {
  const age = config['max_age'];
  return typeof age === 'number' ? age / NS_PER_MS : 0;
};

/** The stream's config, or `undefined` when the cluster has no such stream. */
async function streamConfig(client: NatsClient, stream: string): Promise<StreamConfig | undefined> {
  const { data, error } = await jsRequest(client, `$JS.API.STREAM.INFO.${stream}`, {});
  if (error === undefined) {
    const config = data['config'];
    return typeof config === 'object' && config !== null ? (config as StreamConfig) : {};
  }
  if (error.code === STATUS_NOT_FOUND) return undefined;
  throw new TransportUnavailableError({
    transport: 'nats',
    reason: `could not read stream ${stream}: ${error.description}`,
  });
}

const createStream = (
  client: NatsClient,
  bucket: string,
  ceilingMs: number,
): Promise<JsError | undefined> =>
  jsRequest(client, `$JS.API.STREAM.CREATE.${kvStream(bucket)}`, {
    name: kvStream(bucket),
    subjects: [`$KV.${bucket}.>`],
    // History of one: presence is a current value, never a log. `discard: new` keeps a full
    // bucket from silently dropping the oldest member instead of refusing the newest write.
    max_msgs_per_subject: 1,
    discard: 'new',
    deny_delete: true,
    allow_direct: true,
    allow_rollup_hdrs: true,
    allow_msg_ttl: true,
    // A whole-stream ceiling as well as the per-message TTL: a node that dies mid-put must not be
    // able to leave a member behind forever, whatever happens to its heartbeats.
    max_age: ceilingMs * NS_PER_MS,
    storage: 'file',
    num_replicas: 1,
  }).then(({ error }) => error);

/** Said, never thrown: until 33.5 nothing asked for the update, and the pod works without it. */
export function sayShort(bucket: string, short: KvBucketShort): void {
  const stream = kvStream(bucket);
  const limitNs = String(short.ceilingMs * NS_PER_MS);
  // The API call itself: `nats stream edit` will not touch a KV bucket without a terminal, and
  // `nats kv edit` is refused, since it would turn the per-message TTL off.
  const raise = `nats request '$JS.API.STREAM.UPDATE.${stream}' "$(nats stream info ${stream} --json | jq -c '.config | .max_age = ${limitNs}')"`;
  const ends = `stream ${stream} ends every key after ${String(short.ageMs / 1_000)} s (its max_age)`;
  const lost =
    'a key put for longer is gone by then; a channel position is one, so a page that comes back later reads its data again';
  logger.warn('nats bucket ends keys early', {
    stream,
    cause: short.forbidden
      ? `${ends}, and this NATS user may not raise that: ${short.why}. It is not asked again, and ${lost}`
      : `${ends}, and raising that did not go through: ${short.why}. It is asked again by itself, at growing delays and when the connection comes back; until it goes through ${lost}`,
    fix: short.forbidden
      ? `${raise}   # once, as a user who may; or grant this app publish on $JS.API.STREAM.UPDATE.${stream} and restart it`
      : `nats stream info ${stream} --json | jq .config.max_age   # ${limitNs} or more: it went through since; lower for minutes: nats account info says whether JetStream answers`,
  });
}

/**
 * Raises the limit of the stream as it stands: whatever else an operator set on it is sent back as
 * read. Answers why that did not go through, or `undefined` once it has.
 */
async function raise(
  client: NatsClient,
  stream: string,
  config: StreamConfig,
  ceilingMs: number,
): Promise<Pick<KvBucketShort, 'forbidden' | 'why'> | undefined> {
  try {
    const { error } = await jsRequest(client, `$JS.API.STREAM.UPDATE.${stream}`, {
      ...config,
      max_age: ceilingMs * NS_PER_MS,
    });
    if (error === undefined) return undefined;
    return { forbidden: false, why: `${error.description} (code ${error.code}/${error.errCode})` };
  } catch (error) {
    // The connection went, and whoever comes back with it asks again.
    if (!client.connected) throw error;
    return {
      forbidden: error instanceof TransportForbiddenError,
      why: isUltimateError(error) ? error.cause : renderThrowable(error),
    };
  }
}

/** The bucket, there and keeping a key put for `ttlMs` to its end, or saying how long it does. */
export async function holdKvBucket(
  client: NatsClient,
  bucket: string,
  ttlMs: number,
  options: { readonly raise: boolean } = { raise: true },
): Promise<KvBucketHold> {
  assertBucket(bucket);
  assertServerVersion(client.version);
  const stream = kvStream(bucket);
  const ceilingMs = ceilingFor(ttlMs);
  let config = await streamConfig(client, stream);
  if (config === undefined) {
    const error = await createStream(client, bucket, ceilingMs);
    if (error === undefined) return { coversMs: covers(ceilingMs), raised: false };
    config = error.errCode === STREAM_EXISTS ? await streamConfig(client, stream) : undefined;
  }
  for (let round = 0; ; round += 1) {
    if (config === undefined) {
      throw new TransportUnavailableError({
        transport: 'nats',
        reason: `stream ${stream} is not there, and $JS.API.STREAM.CREATE.${stream} did not make it`,
      });
    }
    const ageMs = ageOf(config);
    const held = { coversMs: covers(ageMs), raised: round > 0 };
    if (held.coversMs >= ttlMs || !options.raise) return held;
    const failed =
      round === RAISE_ROUNDS
        ? { forbidden: false, why: 'another process keeps setting a lower one' }
        : await raise(client, stream, config, ceilingMs);
    if (failed !== undefined) return { ...held, short: { ...failed, ageMs, ceilingMs } };
    config = await streamConfig(client, stream);
  }
}

/**
 * Create the bucket's stream when it is missing, and raise its age limit when a key put for `ttlMs`
 * would not reach its end there; whatever else an existing one holds is left alone. Doing it here
 * rather than in an ops runbook is what lets `x dev` and a fresh cluster boot the same way.
 */
export async function ensureKvBucket(
  client: NatsClient,
  bucket: string,
  ttlMs: number,
): Promise<void> {
  const { short } = await holdKvBucket(client, bucket, ttlMs);
  if (short !== undefined) sayShort(bucket, short);
}
