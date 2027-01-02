/**
 * Projection 3: the typed RPC client. Types come from the action map, paths from
 * the same pure derivation the server uses, so a renamed or mistyped action is a
 * compile error in a Solid component — not a 404 at runtime.
 *
 * `ClientFlight` is a TYPE here and never a value: the fence, the retry loop and the deadline are
 * `@ultimat3/core`'s `client-flight.ts`, so a caller that never calls `clientFlight` does
 * not pay a byte for any of them — an `import type` is erased and the value import would not be.
 * Dedup is deliberately unreachable from this file — a mutation may never join another mutation,
 * and the way that is guaranteed is that `keyFor` is never called here.
 *
 * Every call dispatches through core's `clientTransport`: credentials, the JSON body, the
 * idempotency header, the record envelope and its adoption into the page store, and the principal
 * fence are decided there once. This file adds only what the action alone knows — the build-id
 * check (`onResponse`) and the action-named error decode (`decodeError`). The caller still gets exactly the action's output — the envelope
 * never reaches the return type.
 */
import type {
  ActionPathStyle,
  ClientFlight,
  ClientRetry,
  FetchLike,
  UltimateError,
} from '@ultimat3/core/page';
import {
  actionPath,
  BUILD_ID_HEADER,
  clientStream,
  clientTransport,
  FRAMEWORK_CODE,
  fillWire,
  isJsonObject,
  problemOf,
  remoteTitleOf,
  renderedActionPin,
  renderFixShellArg,
  trimTrailingSlashes,
} from '@ultimat3/core/page';
import type { InferInput, InferOutput, StandardSchemaV1 } from '@ultimat3/schema';
import type { Action, StreamAction } from './action';
import { ActionHttpPathInvalidError, ContractDriftError, RemoteActionError } from './errors-client';
import type { ActionHttp } from './http-path';
import { pageStream } from './page-stream';
import { issuesFromWire } from './wire-issues';

/**
 * Loose constraint on purpose: a map of concrete `Action<In, Out>` values must be
 * assignable to it, while `Client<T>` still recovers each action's exact schemas.
 */
export interface ActionLike {
  readonly kind: 'action';
  readonly name: string;
}

export type ActionMap = Record<string, ActionLike>;

export interface CallOptions {
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  /**
   * Retry THIS call. Honoured only alongside an `idempotencyKey`, and silently narrowed to one
   * attempt without one — a retried mutation with no key is a second write, not a second attempt,
   * and the framework has no way to tell a lost answer from a lost request.
   */
  readonly retry?: ClientRetry;
}

/**
 * `api.publishPost({ postId })` with both sides of the schema inferred; a stream-declaring action's
 * method also carries `.stream(input)`, and only that one — the type is the gate.
 */
export type Client<TActions extends ActionMap> = {
  readonly [K in keyof TActions]: TActions[K] extends StreamAction<
    infer TIn,
    infer TOut,
    infer TChunk
  >
    ? StreamClientMethod<TIn, TOut, TChunk>
    : TActions[K] extends Action<infer TIn, infer TOut>
      ? ClientMethod<TIn, TOut>
      : never;
};

export type ClientMethod<TIn extends StandardSchemaV1, TOut extends StandardSchemaV1> = (
  input: InferInput<TIn>,
  options?: CallOptions,
) => Promise<InferOutput<TOut>>;

/**
 * A stream-declaring action's method: the ordinary call, plus `.stream(input)` — each chunk as the
 * server yields it, and the generator's RETURN value is the output. `POST` with
 * `accept: text/event-stream` through core's `clientStream`, never `EventSource`.
 */
export type StreamClientMethod<
  TIn extends StandardSchemaV1,
  TOut extends StandardSchemaV1,
  TChunk extends StandardSchemaV1,
> = ClientMethod<TIn, TOut> & {
  stream(
    input: InferInput<TIn>,
    options?: Omit<CallOptions, 'retry'>,
  ): AsyncGenerator<InferOutput<TChunk>, InferOutput<TOut>, undefined>;
};

/** Core's one declaration, re-exported by name so `import type { FetchLike }` keeps resolving. */
export type { FetchLike } from '@ultimat3/core/page';

export interface ClientOptions {
  readonly baseUrl: string;
  readonly fetch?: FetchLike;
  /** Sent on every call; a differing server build id raises X_CONTRACT_DRIFT. */
  readonly buildId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Opt-in flight control — `clientFlight({ … })`. Absent, a call is one dispatch and
   * nothing else, which is what every caller written before this option existed already gets.
   */
  readonly flight?: ClientFlight;
  /**
   * The style of a server that is NOT the one that rendered this page — a script, another
   * service. A browser states nothing: the server stamps its `defineApi({ http: { pathStyle } })`
   * into the document and every path is derived under that. With no document and no value here it
   * is `'resource'`, the server's default; a server reached under the wrong one answers
   * `X_CONTRACT_DRIFT` naming the style it serves. A per-action `http.path` pin is honoured by
   * `action.client()` (it holds the declaration); the name-only `rpc()` proxy cannot see one, so a
   * pinned action is called through its own client.
   */
  readonly pathStyle?: ActionPathStyle;
}

/**
 * The typed client for a whole action map: `rpc<Api['actions']>({ baseUrl })`. One blessed
 * name — there is no `createClient` twin to choose between.
 */
export function rpc<TActions extends ActionMap>(options: ClientOptions): Client<TActions> {
  const proxy = new Proxy(
    {},
    {
      get(_target, property: string | symbol) {
        // `then` is `undefined` for the same reason a symbol is, and `queryClient` draws the line
        // in the same place: `await client` reads it, so a method there makes the client a
        // thenable that posts an action named "then" and resolves the await to its answer.
        if (typeof property !== 'string' || property === 'then') return undefined;
        return clientMethodFor(property, options);
      },
    },
  );
  // The proxy realizes the mapped type structurally; TS cannot check a Proxy.
  return proxy as Client<TActions>;
}

/**
 * One action's method — what `rpc` proxies to and what `action.client()` returns.
 * Both spellings are the same call, so a per-action client can never drift from the
 * map-wide one.
 */
export function clientMethodFor<TInput extends StandardSchemaV1, TOutput extends StandardSchemaV1>(
  name: string,
  options: ClientOptions,
  pinned?: ActionHttp,
): ClientMethod<TInput, TOutput> {
  // No default here: for a caller naming no style, `actionPath` asks the document the server
  // rendered, and that answer must be the same one `useMutation` and the outbox replay get.
  // A pin by name (`rpc`) is the one the server stamped into this document (`renderedActionPin`);
  // a declaration's own (`.client()`) wins, and with neither the style derives the path. A
  // declared method with no path still names the verb when no stamp does (a server has none).
  const pin = pinned?.path === undefined ? renderedActionPin(name) : pinned;
  const path = pin?.path ?? actionPath(name, options.pathStyle);
  const method = pin?.method ?? pinned?.method ?? 'POST';
  const base = trimTrailingSlashes(options.baseUrl);
  const onResponse = (response: Response): void =>
    assertSameBuild(options.buildId, response.headers.get(BUILD_ID_HEADER), name);
  const decodeError = (
    status: number,
    text: string,
    retryAfterSeconds?: number,
  ): UltimateError | undefined => toUltimateError(text, status, name, retryAfterSeconds);
  // Erased at the wire seam; the response type is this action's by construction.
  const call: ClientMethod<TInput, TOutput> = (input, callOptions = {}) => {
    let wire: { readonly url: string; readonly body: unknown };
    try {
      wire = wireOf(name, base, path, input);
    } catch (error) {
      // A rejection like every other refusal of a call, never a throw out of a Promise-returning one.
      return Promise.reject(error);
    }
    const { url, body } = wire;
    return clientTransport({
      method,
      url,
      body,
      headers: headersFor(options),
      signal: callOptions.signal,
      idempotencyKey: callOptions.idempotencyKey,
      flight: options.flight,
      // Only alongside a key: a retried mutation with no key is a second write, not a second
      // attempt, so the flight's own policy is overridden with one attempt rather than inherited.
      // With a key, an absent per-call policy is `undefined`, which the flight reads as "mine".
      retry: callOptions.idempotencyKey === undefined ? ONCE : callOptions.retry,
      onResponse,
      decodeError,
      fetchImpl: options.fetch,
    }) as Promise<InferOutput<TOutput>>;
  };
  // On every method, because the name-only `rpc` proxy cannot see a declaration: the TYPE offers
  // it only where the action streams, and a server that does not stream answers JSON, which
  // `clientStream` returns as the output. Never retried: a stream is not an idempotent replay.
  async function* stream(
    input: InferInput<TInput>,
    callOptions: Omit<CallOptions, 'retry'> = {},
  ): AsyncGenerator<unknown, InferOutput<TOutput>, undefined> {
    // Inside the generator, so a refusal arrives on the first pull like every other one.
    const { url, body } = wireOf(name, base, path, input);
    return yield* pageStream(name, callOptions.signal, (signal) =>
      clientStream<unknown, InferOutput<TOutput>>({
        url,
        body,
        headers: headersFor(options),
        signal,
        idempotencyKey: callOptions.idempotencyKey,
        onResponse,
        decodeError,
        fetchImpl: options.fetch,
      }),
    );
  }
  return Object.assign(call, { stream });
}

/**
 * A `:param` pin's URL, filled from the input the way the server's router reads it back (each value
 * one encoded segment), and the body without those keys — the URL carries them. A static path is
 * the whole input as the body, as every unpinned call always sent. A missing value is refused
 * before any request exists.
 */
function wireOf(
  name: string,
  base: string,
  path: string,
  input: unknown,
): { readonly url: string; readonly body: unknown } {
  const filled = fillWire(path, input);
  if (!filled.ok) {
    throw new ActionHttpPathInvalidError({
      name,
      path,
      reason: `:${filled.missing} ${filled.reason}`,
      fix: `${name}.client(options)({ ${filled.missing}: '<value>', ... }) — a non-empty string, the URL's :${filled.missing}`,
    });
  }
  return { url: `${base}${filled.url}`, body: filled.rest ?? {} };
}

/** One attempt, and no retry at all. What a mutation carrying no idempotency key is allowed. */
const ONCE: ClientRetry = { attempts: 1 };

/**
 * The caller's headers plus the build id. The trace and the request budget are NOT here: the
 * transport adds them server-side from its outbound-header slot (`@ultimat3/core`'s
 * `outbound-headers.ts`), before these, so an explicit `traceparent` still wins — and a browser,
 * which never has a trace, no longer bundles telemetry to learn that.
 */
function headersFor(options: ClientOptions): Readonly<Record<string, string>> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.buildId !== undefined) headers[BUILD_ID_HEADER] = options.buildId;
  return headers;
}

/**
 * Version skew is a contract problem, not a network problem: the client holds
 * types from build A while build B answers. Fail loudly so the shell reloads.
 */
function assertSameBuild(
  clientBuild: string | undefined,
  serverBuild: string | null,
  name: string,
): void {
  if (clientBuild === undefined || serverBuild === null) return;
  if (clientBuild === serverBuild) return;
  throw new ContractDriftError(
    `client build ${clientBuild} called ${name} on server build ${serverBuild}`,
    'location.reload()   // picks up the new client bundle',
  );
}

/**
 * `application/problem+json` back into the error the server threw. The code rides along
 * verbatim — carrying one is the point of the document — but it is a code this bundle may never
 * have registered, so the result is a `RemoteActionError`: marked remote-origin, and linked only
 * to a page that exists.
 *
 * A body naming no framework code is a proxy answering rather than the app, and that answer is
 * `undefined` here: the transport's shared decode makes it `X_CLIENT_TRANSPORT_FAILED`, the SAME
 * code a query gets for the same failure. `X_RPC_FAILED` was this branch until 21.0.0; the code
 * stays registered (shipped codes never change) and nothing in the framework throws it now.
 */
function toUltimateError(
  text: string,
  status: number,
  name: string,
  retryAfterSeconds: number | undefined,
): UltimateError | undefined {
  // `problemOf` is total — a gateway's HTML, an empty body and a truncated stream all answer `{}`,
  // which carries no `code` and therefore falls through to the transport's decode.
  const body = problemOf(text);
  const code = body['code'];
  if (typeof code !== 'string' || !FRAMEWORK_CODE.test(code)) return undefined;
  return new RemoteActionError({
    action: name,
    status,
    code,
    // Core's reader, so an island titles an http refusal it never loaded the table for.
    title: remoteTitleOf(body['title']),
    retryAfterSeconds,
    // Parsed, never taken: `body` is whatever answered the request. A list this build cannot read
    // is dropped rather than repaired, and `cause` below still carries every rejection in it.
    issues: issuesFromWire(body['issues']),
    issuesTruncated: body['issuesTruncated'] === true ? true : undefined,
    meta: metaFromWire(body['meta']),
    requestId: body['requestId'],
    cause: stringOr(body['cause'] ?? body['detail'], `${name} failed with ${status}`),
    fix: stringOr(body['fix'], `x actions show ${renderFixShellArg(name, '<action-name>')} --json`),
    // RFC-9457's `type` IS a documentation URI, so a server that sends no `docs` extension has
    // still offered one. Both travel, in preference order: `??` picked `docs` on presence alone,
    // so a `javascript:` one hid a perfectly good `type` behind it. `remoteDocs` takes the first
    // that is an absolute HTTP(S) URL — neither is trusted for being there.
    docs: [nonEmpty(body['docs']), nonEmpty(body['type'])],
  });
}

/**
 * The document's `meta` member, or nothing. Parsed JSON is JSON-safe by construction, so the only
 * work is shape: an object, copied own key by own key onto a fresh record. `issues` and its flag
 * `issuesTruncated` are skipped because they have their own reader up top, and `__proto__` because
 * `JSON.parse` mints it as a real own key — copied by assignment it would replace the prototype
 * of the error's `meta`, which the reporter and the overlay walk. EMPTY is `undefined`: an
 * `{}` under `meta` would say the server declared keys and sent none.
 */
function metaFromWire(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isJsonObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  let carried = 0;
  for (const [key, member] of Object.entries(value)) {
    if (key === 'issues' || key === 'issuesTruncated' || key === '__proto__') continue;
    Object.defineProperty(out, key, {
      value: member,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    carried += 1;
  }
  return carried === 0 ? undefined : out;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringOr(value: unknown, fallback: string): string {
  return nonEmpty(value) ?? fallback;
}
