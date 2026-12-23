// The production embedder: one HTTP client for the `/v1/embeddings` request shape.
//
// Anthropic ships no embeddings endpoint, and its documented partner speaks the same
// `{ model, input[] }` -> `{ data: [{ index, embedding }] }` shape as every other hosted or
// self-hosted embedder worth pointing at. So there is ONE remote embedder rather than one per
// vendor: `baseUrl` selects the provider and nothing else changes. A second class per vendor
// would be a second thing to learn for a difference that does not exist on the wire.

import {
  abandonment,
  finiteCount,
  isUltimateError,
  readWithinLimit,
  renderThrowable,
} from '@ultimat3/core';
import { outboundResponse } from '@ultimat3/core/outbound';
import type { Embedder } from './embeddings';
import { normalizeVector } from './embeddings';
import { detailOf, detailScreen, withoutKey } from './error-body';
import { AiKeyMissingError, AiTransportError, EmbedderDimMismatchError } from './errors';
import type { AiFetch } from './fetch-seam';

const API_KEY_ENV = 'EMBEDDINGS_API_KEY';
const DEFAULT_BASE_URL = 'https://api.voyageai.com/v1';
/** Providers cap a batch around 128 inputs; 96 leaves headroom for long texts. */
const DEFAULT_BATCH_SIZE = 96;
/**
 * A hosted endpoint is a third party and `baseUrl` is app config, so neither its latency nor its
 * response size is ours to assume. 30s is longer than any healthy embedding batch and shorter than
 * a job lease; 32 MiB is an order of magnitude past the worst legitimate batch (96 inputs x 3072
 * dimensions of JSON floats is under 4 MiB), so nothing real hits it and nothing unreal is held.
 */
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Named in every bound refusal, so the fix names the constructor argument the app wrote. */
const SUBJECT = 'RemoteEmbedder';

export interface RemoteEmbedderInput {
  /** The provider's model id. Doubles as the embedder name, so a store records what wrote it. */
  readonly name: string;
  /**
   * Declared once, checked on EVERY response. A provider that quietly changes width would
   * otherwise poison a store one batch at a time, and cosine similarity does not complain.
   */
  readonly dimension: number;
  /** Reads `EMBEDDINGS_API_KEY` when omitted. Absent at call time is a labelled throw. */
  readonly apiKey?: string;
  /** Any endpoint speaking the same shape. Defaults to Voyage. */
  readonly baseUrl?: string;
  /** Inputs per request. Larger calls are split; the provider's own cap is not the caller's. */
  readonly batchSize?: number;
  /** Deadline for ONE batch request. Defaults to 30s; `AbortSignal.timeout` enforces it. */
  readonly timeoutMs?: number;
  /** Bytes this process will hold of one response. Defaults to 32 MiB. */
  readonly maxResponseBytes?: number;
  /** Injectable so a test can assert the request body without a network. Defaults to `fetch`. */
  readonly fetch?: AiFetch;
}

/** An HTTP embeddings endpoint — the one way to build one; the class is a type only. */
export function remoteEmbedder(input: RemoteEmbedderInput): RemoteEmbedder {
  return new RemoteEmbedder(input);
}

export class RemoteEmbedder implements Embedder {
  readonly name: string;
  readonly dimension: number;
  private readonly config: RemoteEmbedderInput;
  /**
   * The three numeric bounds, resolved and SCREENED once when the embedder is built rather than
   * read fresh per batch. Each of the three failed differently and none of them raised anything a
   * caller could act on: `batchSize: 0` never advanced the loop and issued the same empty request
   * to a paid endpoint forever, `batchSize: NaN` sent ONE request of zero inputs and answered zero
   * vectors for however many texts it was handed, `timeoutMs: NaN` threw a `TypeError` out of
   * `AbortSignal.timeout` that this file's own `catch` re-dressed as `X_AI_PROVIDER_UNAVAILABLE` —
   * a config typo reported as a transport failure, which the gateway then RETRIES — and
   * `maxResponseBytes: NaN` reached core's reader, which refuses it correctly but only after the
   * request has been paid for, in a message about `readWithinLimit` rather than about this option.
   */
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(input: RemoteEmbedderInput) {
    this.name = input.name;
    this.dimension = finiteCount(SUBJECT, 'dimension', input.dimension, 1);
    this.batchSize = finiteCount(SUBJECT, 'batchSize', input.batchSize ?? DEFAULT_BATCH_SIZE, 1);
    // A floor of 1 rather than 0: `AbortSignal.timeout(0)` aborts on the next tick, so a zero here
    // is not "no deadline" — it is every request failing before the socket is even opened.
    this.timeoutMs = finiteCount(SUBJECT, 'timeoutMs', input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1);
    this.maxResponseBytes = finiteCount(
      SUBJECT,
      'maxResponseBytes',
      input.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    );
    this.config = input;
  }

  /**
   * Batches are issued in sequence, not in parallel: a 50k-chunk corpus fanned out at once
   * reproduces the rate limit it is trying to get through, and order must survive either way.
   */
  async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
    if (texts.length === 0) return [];
    const size = this.batchSize;
    const vectors: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += size) {
      vectors.push(...(await this.batch(texts.slice(start, start + size))));
    }
    return vectors;
  }

  private async batch(texts: readonly string[]): Promise<readonly Float32Array[]> {
    const apiKey = this.config.apiKey ?? Bun.env[API_KEY_ENV];
    if (apiKey === undefined || apiKey === '') {
      throw new AiKeyMissingError({ provider: this.name, envVar: API_KEY_ENV });
    }
    const doFetch: AiFetch =
      this.config.fetch ??
      ((input, init) => fetch(input, { ...init, signal: init.signal ?? null }));
    const timeoutMs = this.timeoutMs;
    const url = `${this.config.baseUrl ?? DEFAULT_BASE_URL}/embeddings`;
    let response: Response;
    try {
      // Through core's `outbound()`: `timeoutMs` bounds the WHOLE batch, the ambient request's
      // signal and deadline end it, and an embedding is a pure read of its input, so a 5xx or a
      // throttle is retried inside that bound (`idempotent: true`). The body is capped as it lands.
      response = await outboundResponse(
        {
          url,
          vendor: this.name,
          dial: 'named',
          method: 'POST',
          idempotent: true,
          deadlineMs: timeoutMs,
          maxBytes: this.maxResponseBytes,
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.name, input: texts }),
        },
        { fetch: doFetch },
      );
    } catch (error) {
      // A caller gone keeps its own reason; the cap is the over-limit refusal below, said once.
      if (abandonment() !== undefined) throw error;
      if (isUltimateError(error) && error.code === 'X_OUTBOUND_TOO_LARGE') {
        throw new AiTransportError({
          provider: this.name,
          status: 200,
          detail: `response body is over the limit of ${this.maxResponseBytes} bytes`,
          envVar: API_KEY_ENV,
        });
      }
      throw new AiTransportError({
        provider: this.name,
        // `renderThrowable`, never `error instanceof Error` and `.message`: `fetch` is injected
        // and the endpoint is app config, so the rejection is a value this package did not build —
        // and `instanceof` RUNS a `Proxy`'s `getPrototypeOf` trap, whose throw escapes this very
        // `catch` and replaces a coded refusal with an uncoded crash.
        detail: `${withoutKey(renderThrowable(error), apiKey)} — no answer within ${timeoutMs}ms (deadline, egress, DNS or TLS)`,
        envVar: API_KEY_ENV,
      });
    }
    if (!response.ok) {
      throw new AiTransportError({
        provider: this.name,
        status: response.status,
        // The shared reader and the shared scrub: a proxy echoing the bearer header into its 4xx
        // body put the key into an error that reaches a log, a span and a problem document.
        detail: await detailOf(response, detailScreen(apiKey)),
        envVar: API_KEY_ENV,
      });
    }
    // Read through core's counting reader rather than `response.json()`: a body is buffered whole
    // before anything measures it otherwise, and a `content-length` a remote wrote is not a bound.
    const maxBytes = this.maxResponseBytes;
    const read = await readWithinLimit(response.body, maxBytes);
    if ('over' in read) {
      throw new AiTransportError({
        provider: this.name,
        status: response.status,
        detail: `response body is at least ${read.over} bytes, limit is ${maxBytes}`,
        envVar: API_KEY_ENV,
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      throw this.malformed('the response body is not valid JSON');
    }
    return this.decode(payload, texts.length);
  }

  private decode(payload: unknown, expected: number): readonly Float32Array[] {
    const data = asRecord(payload)?.['data'];
    if (!Array.isArray(data) || data.length !== expected) {
      throw this.malformed(`expected ${expected} embeddings, got ${countOf(data)}`);
    }
    // Keyed by the provider's own `index` rather than array position: the two agree today, and
    // a store written in the wrong order is a silent relevance collapse if they ever stop.
    const vectors = new Array<Float32Array | undefined>(expected);
    for (let position = 0; position < data.length; position += 1) {
      const entry = asRecord(data[position]);
      const index = entry?.['index'];
      const slot = typeof index === 'number' ? index : position;
      if (!Number.isInteger(slot) || slot < 0 || slot >= expected) {
        throw this.malformed(`embedding at position ${position} claims index ${String(index)}`);
      }
      vectors[slot] = this.vectorOf(entry?.['embedding'], position);
    }
    const missing = vectors.indexOf(undefined);
    if (missing !== -1) throw this.malformed(`no embedding for input ${missing}`);
    return vectors.filter((vector): vector is Float32Array => vector !== undefined);
  }

  /**
   * L2 normalised on the way in, like every other embedder here, so a vector's scale is never the
   * provider's choice. Providers already return unit vectors, which makes this a no-op — but
   * "already" is a property of today's provider, not of the interface.
   */
  private vectorOf(raw: unknown, position: number): Float32Array {
    if (!Array.isArray(raw))
      throw this.malformed(`embedding at position ${position} is not an array`);
    if (raw.length !== this.dimension) {
      throw new EmbedderDimMismatchError({
        embedder: this.name,
        expected: this.dimension,
        received: raw.length,
      });
    }
    const vector = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      const value: unknown = raw[i];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw this.malformed(`embedding at position ${position} has a non-numeric component`);
      }
      vector[i] = value;
    }
    return normalizeVector(vector);
  }

  private malformed(detail: string): AiTransportError {
    return new AiTransportError({ provider: this.name, detail });
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function countOf(data: unknown): string {
  return Array.isArray(data) ? String(data.length) : 'no data array';
}
