// `POST /mcp` — the HTTP transport.
//
// Exported as a route DESCRIPTOR rather than a mounted handler: a host owns the lifecycle (ALS
// context, tracing) and mounts this, while the descriptor stays drivable from a bare `Request` in
// a test. Three things travel with it that a generic route table cannot infer:
//
//  1. `rateLimitClass(body)` — all MCP traffic is one URL, so a per-route bucket would
//     charge `initialize` and every read to the write bucket and throttle an agent on its
//     handshake. The server classifies each body instead.
//  2. `limits`, ENFORCED HERE since 2026-08-24 and by nothing before it. The two above were
//     published on the descriptor and read by no mount point: `x mcp serve` runs `handle` in a
//     bare `Bun.serve` and `defineAppMcp` returns the route to the app, so the type promised 20
//     writes a minute and the real ceiling was Bun's accept rate. It cannot be enforced from
//     OUTSIDE either: `rateLimitClass(body)` takes an already-parsed body and `handle` is the only
//     thing that parses one, so a limiter above it would have to consume the request stream first.
//     The maths, the `Bucket` and the store are `@ultimat3/http`'s — tier 2, a downward import,
//     and never a second token bucket written here.
//  3. `authenticate` — a bearer token resolves to an Actor of kind 'agent'. An agent is
//     never silently upgraded to the user behind the token; policies see 'agent' and can
//     refuse what a human would be allowed.

import type { Actor, Clock } from '@ultimat3/core';
import { finiteCount, fixFor, readWithinLimit, systemClock } from '@ultimat3/core';
import type { RequestFacts as McpRequestFacts, RateLimitStore } from '@ultimat3/http';
import { memoryRateLimitStore, metBeforeWork, requestFacts, toBucket } from '@ultimat3/http';
import { McpBodyTooLargeError } from './errors-transport';
import type { McpOAuth } from './oauth-metadata';
import {
  assertMcpOAuth,
  assertScopeTokens,
  bearerChallenge,
  metadataPaths,
  metadataUrlFor,
  protectedResourceMetadata,
  resourceUrl,
  supportedScopes,
} from './oauth-metadata';
import { answerIn, headerRefusal, httpStatusOf, revisionOf } from './protocol-era';
import type { McpCaller, McpRole, McpVerbClass } from './registry';
import type { McpServer } from './server';
import {
  json,
  NO_STORE_HEADERS,
  notAnAgent,
  originRefusal,
  unauthorized,
} from './transport-http-answers';
import { mcpDoor, type TurnedAway } from './transport-http-door';
import { callerMeter, type Spent } from './transport-http-meters';
import { errorResponse, INVALID_REQUEST, PARSE_ERROR, refusalMessage } from './wire';

/**
 * The same 1 MiB `@ultimat3/http`'s `bodyLimitBytes` defaults to. This descriptor is driven from a
 * bare `Request` and never passes through that pipeline, so without a cap here Bun's 128 MiB
 * default was the only ceiling — and `x mcp serve` and `httpServer` both pass no
 * `maxRequestBodySize`.
 */
export const DEFAULT_MCP_BODY_LIMIT_BYTES = 1_048_576;

/** The window every number in `MCP_RATE_LIMITS` is spent over. One minute, per class, per actor. */
export const MCP_RATE_LIMIT_WINDOW_MS = 60_000;

/** Requests per minute per caller, by class. Reads are cheap; a write may run migrations. */
export const MCP_RATE_LIMITS: Readonly<Record<McpVerbClass, number>> = {
  read: 120,
  write: 20,
};

/**
 * Failed authentications per minute per ADDRESS. An address past it is refused before
 * `resolveToken` runs, so guessing tokens is bounded and a valid guess is answered the same 429.
 */
export const MCP_UNAUTHENTICATED_LIMIT = 20;

/**
 * How many times its whole allowance, reads and writes together, one token may send before it is refused
 * unread. No limit an honest client meets: it is for one that goes on after each 429.
 */
const SENT_PER_ALLOWANCE = 4;

/** `rateLimits` as declared: the two per-actor classes, and the per-address failure allowance. */
export type McpRateLimits = Readonly<Record<McpVerbClass, number>> & {
  /** Failed authentications per minute per address. Defaults to `MCP_UNAUTHENTICATED_LIMIT`. */
  readonly unauthenticated?: number | undefined;
};

/** What a token resolves to. `null` = unauthenticated, answered 401 with no catalog. */
export interface ResolvedToken {
  /** The actor half. Per-call tenancy is NOT here: a `tenant` option on the server refines the actor per call, server-side. */
  readonly actor: Actor;
  readonly scopes: ReadonlySet<string>;
  readonly role?: McpRole;
}

export interface McpHttpTransportInput {
  readonly server: McpServer;
  /**
   * Resolve an OAuth bearer / personal token to a caller. The framework supplies the token and
   * how the request arrived (`McpRequestFacts`: the host-resolved address, user agent, `Origin`,
   * path) — so a token can be bound to a network or refused from a browser origin. Credential
   * storage belongs to `@ultimat3/policy` and the app, never here. A one-argument resolver is
   * still one: the facts are an extra argument it may ignore.
   */
  resolveToken(
    token: string,
    facts: McpRequestFacts,
  ): Promise<ResolvedToken | null> | ResolvedToken | null;
  /** Route path. Overridable so an app can mount a second, app-scoped surface. */
  readonly path?: string;
  /** Bytes this transport will hold for one request. Defaults to `DEFAULT_MCP_BODY_LIMIT_BYTES`. */
  readonly bodyLimitBytes?: number | undefined;
  /**
   * Requests per minute per caller, by class — defaults to `MCP_RATE_LIMITS` — and failed
   * authentications per minute per address (`unauthenticated`, `MCP_UNAUTHENTICATED_LIMIT`).
   */
  readonly rateLimits?: McpRateLimits | undefined;
  /**
   * Where the buckets are counted. Defaults to a per-PROCESS memory store, which is the honest
   * default for `x mcp serve` and a lie for N replicas behind one URL — each would enforce the
   * full allowance on its own. A fleet passes `postgresRateLimitStore({ executor })` from
   * `@ultimat3/http`, the same store the web role's limiter takes.
   */
  readonly rateLimitStore?: RateLimitStore | undefined;
  /** The one clock the buckets refill on. Defaulted, never read inline, so a test can freeze it. */
  readonly clock?: Clock | undefined;
  /**
   * Publish RFC 9728 protected-resource metadata and name it in every 401's `WWW-Authenticate` —
   * the discovery an OAuth-capable MCP client (a remote connector) starts from. Absent, the 401
   * says `Bearer realm="ultimate-mcp"` as it always did.
   */
  readonly oauth?: McpOAuth | undefined;
  /** `scopes_supported` when `oauth.scopesSupported` is not stated: the app's scope names. */
  readonly scopes?: readonly string[] | undefined;
}

/** How the host saw the request — what a bare `Request` behind a TLS-terminating proxy cannot say. */
export interface McpRequestOrigin {
  /**
   * The PUBLIC origin, `https://www.example.com`: the URLs this route publishes, and the self origin
   * a browser's `Origin` is proven against. Defaults to the request URL's own. Both are read off
   * the Host, so a DNS-rebound name proves same-origin: a server that serves only this machine
   * refuses a non-loopback Host before calling `handle` (`x mcp serve`, `mcpHostRefused`).
   */
  readonly origin?: string | undefined;
  /**
   * An EXACT allowance for a sibling origin — the app's `http.cors.origins`, through
   * `@ultimat3/http`'s `originListed`. Absent: the request's own origin only.
   */
  readonly listed?: ((origin: string) => boolean) | undefined;
  /**
   * The caller's address as the host resolved it (a trusted proxy's `x-forwarded-for` honoured) —
   * what failed authentications are counted against. Absent, they are not counted here: one
   * shared key would let a stranger's failures lock every agent out.
   */
  readonly address?: string | undefined;
  /**
   * The host looked and nobody can tell where this caller is, as of a socket closed before it was
   * asked: whoever floods can do that each time. All of those are counted as one address, and
   * `resolveToken` is told `null`, as it is without an `address`.
   */
  readonly addressUnknown?: boolean | undefined;
}

/** The metadata half of an `oauth` route: where to serve it and what to answer. */
export interface McpProtectedResource {
  /** `/.well-known/oauth-protected-resource/mcp` and the root one. `GET`, public. */
  readonly paths: readonly string[];
  /** The document, for the public origin the request arrived on. */
  document(origin: string): Record<string, unknown>;
}

export interface McpRouteDescriptor {
  readonly method: 'POST';
  readonly path: string;
  /** Bucket for one already-parsed body. Metering only — never an authz decision. */
  rateLimitClass(body: unknown): McpVerbClass;
  /** Requests per minute per caller, by class — what `handle` actually spends against. */
  readonly limits: McpRateLimits;
  /** Present exactly when the route was built with `oauth`. */
  readonly protectedResource?: McpProtectedResource;
  handle(request: Request, seen?: McpRequestOrigin): Promise<Response>;
}

/** A call that may run: what was sent, by whom, and the allowance its answer is charged to. */
interface Admitted extends Pick<Spent, 'charge'> {
  readonly body: unknown;
  readonly caller: McpCaller;
}

export function mcpHttpRoute(input: McpHttpTransportInput): McpRouteDescriptor {
  const { server } = input;
  // At CONSTRUCTION, beside the two buckets and for the same reason: `readWithinLimit` refuses a
  // non-finite cap, but it does so on the first request an agent makes and only after
  // `resolveToken` has run — a number that cannot be enforced must fail where an author can act on
  // it. Floor of 0 because `@ultimat3/http`'s `bodyLimitBytes` accepts 0, and these two must not
  // answer one question two ways.
  const bodyLimitBytes = finiteCount(
    'mcpHttpRoute',
    'bodyLimitBytes',
    input.bodyLimitBytes ?? DEFAULT_MCP_BODY_LIMIT_BYTES,
    0,
  );
  const limits: McpRateLimits = input.rateLimits ?? MCP_RATE_LIMITS;
  const clock = input.clock ?? systemClock;
  const store = input.rateLimitStore ?? memoryRateLimitStore();
  // Built once, at construction: `toBucket` refuses an unusable pair (`X_RATE_LIMIT_INVALID`), and
  // a number that cannot be enforced must fail where an author can act on it rather than on the
  // first request an agent makes.
  const readBucket = toBucket('mcpHttpRoute rateLimits.read', {
    limit: limits.read,
    windowMs: MCP_RATE_LIMIT_WINDOW_MS,
  });
  const writeBucket = toBucket('mcpHttpRoute rateLimits.write', {
    limit: limits.write,
    windowMs: MCP_RATE_LIMIT_WINDOW_MS,
  });

  // A COUNT of failures, screened where it is declared: `toBucket` alone would read `NaN` as a
  // bound only at its own check, and `??` never fires for one.
  const unauthenticated = finiteCount(
    'mcpHttpRoute',
    'rateLimits.unauthenticated',
    limits.unauthenticated ?? MCP_UNAUTHENTICATED_LIMIT,
    1,
  );
  const failureBucket = toBucket('mcpHttpRoute rateLimits.unauthenticated', {
    limit: unauthenticated,
    windowMs: MCP_RATE_LIMIT_WINDOW_MS,
  });
  const tokenBucket = toBucket('mcpHttpRoute rateLimits.read + rateLimits.write', {
    limit: SENT_PER_ALLOWANCE * (limits.read + limits.write),
    windowMs: MCP_RATE_LIMIT_WINDOW_MS,
  });
  const path = input.path ?? '/mcp';
  const scope = path === '/mcp' ? 'mcp' : `mcp:${path}`;
  const metering = { scope, store, clock, audience: server.errorAudience };
  const callers = callerMeter(metering, { read: readBucket, write: writeBucket });
  const door = mcpDoor(metering, failureBucket, tokenBucket);

  const oauth = input.oauth;
  if (oauth !== undefined) assertMcpOAuth(oauth);
  const scopes = input.scopes ?? [];
  // What the 401 names in `scope="…"` — only on an `oauth` route, the one a client discovers from.
  const challengeScopes = oauth === undefined ? [] : supportedScopes(oauth, scopes);
  assertScopeTokens(challengeScopes);
  const resourceOf = (request: Request, seen: McpRequestOrigin | undefined): string | undefined =>
    oauth === undefined
      ? undefined
      : resourceUrl(oauth, seen?.origin ?? new URL(request.url).origin, path);

  /** Who is calling, and what: or the answer of a call that is not dispatched. */
  const admit = async (
    request: Request,
    seen: McpRequestOrigin | undefined,
  ): Promise<Response | Admitted> => {
    const address = seen?.address ?? (seen?.addressUnknown === true ? null : undefined);
    // Built once per request: the resolver's second argument and every refusal's audit facts.
    // The address inside is the host's answer (`seen.address`), never a header read here.
    const facts = requestFacts({
      headers: request.headers,
      url: request.url,
      address: address ?? undefined,
    });
    const audit = server.audit;
    // A browser page that cannot be shown to be this app's is refused before the token is read,
    // so a token in its hands decides nothing — core's `proveSameOrigin`, the rule CSRF, the sync
    // upgrade and `/_x` answer to. A client process sends no `Origin` and is never asked.
    const foreign = originRefusal({
      origin: facts.origin,
      secFetchSite: request.headers.get('sec-fetch-site'),
      self: seen?.origin ?? new URL(request.url).origin,
      listed: seen?.listed ?? (() => false),
      path,
    });
    const turnAway = (
      reason: 'origin-refused' | 'missing-token' | 'rejected-token',
      { answer, event }: TurnedAway,
    ): Response => {
      if (event !== 'none') {
        audit.authRefused(event === 'refused' ? reason : 'throttled', answer.status, facts);
      }
      return answer;
    };
    if (foreign !== undefined) {
      return turnAway('origin-refused', await door.refuse('foreign-origin', address, foreign));
    }
    // Every authentication answer lands BEFORE the body is read. Parsing first meant a caller
    // holding a rejected token still learned whether its JSON was well formed — `400 parse
    // error` for one payload and `401` for the next is exactly the oracle the 401 exists to
    // remove, and it costs nothing to close: the body is not an input to any of these.
    const resource = resourceOf(request, seen);
    const metadataUrl = resource === undefined ? undefined : metadataUrlFor(resource);
    const token = bearerToken(request);
    if (token === null) {
      const challenged = unauthorized(bearerChallenge(metadataUrl, false, challengeScopes));
      return turnAway('missing-token', await door.refuse('no-token', address, challenged));
    }
    // BEFORE the credential store is asked: counting only after the fact turned a 401 into a 429 and
    // still answered a valid guess.
    const place = await door.admit(address, token);
    if ('answer' in place) return turnAway('rejected-token', place);
    let resolved: ResolvedToken | null;
    try {
      resolved = await input.resolveToken(token, facts);
    } catch (error) {
      throw await place.broke(error);
    }
    if (resolved === null) {
      const challenged = unauthorized(bearerChallenge(metadataUrl, true, challengeScopes));
      return turnAway('rejected-token', await place.failed(challenged));
    }
    place.worked();
    const { actor } = resolved;
    if (!isAgentActor(actor)) {
      const refused = await callers.refusing(actor, notAnAgent());
      const { status } = refused;
      audit.authRefused(status === 429 ? 'throttled' : 'not-an-agent', status, facts);
      return refused;
    }

    // Read through the counting reader, never `request.json()`: the cap has to be enforced
    // WHILE the bytes arrive, or a `transfer-encoding: chunked` payload is materialised in full
    // before anything measures it. Core owns the reader so this and `UltimateRequest.#read`
    // cannot drift.
    const read = await readWithinLimit(request.body, bodyLimitBytes);
    if ('over' in read) {
      // Still the JSON-RPC envelope on `id: null` — a client library parses that and a consumer
      // has pinned it — and the stdio transport answers the same condition the same way. What
      // travels now is the refusal: the code, both numbers, and the two moves that end it,
      // built by the error that owns the wording so the two transports cannot drift.
      const refusal = new McpBodyTooLargeError({
        transport: 'http',
        limit: bodyLimitBytes,
        over: read.over,
      });
      const fix = fixFor(refusal, server.errorAudience);
      return callers.refusing(
        actor,
        json(
          errorResponse(null, INVALID_REQUEST, refusalMessage({ cause: refusal.cause, fix }), {
            code: refusal.code,
            cause: refusal.cause,
            fix,
            docs: refusal.docs,
            limit: bodyLimitBytes,
          }),
          413,
        ),
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(read.bytes));
    } catch {
      const unread = errorResponse(null, PARSE_ERROR, 'request body is not valid JSON');
      return callers.refusing(actor, json(unread, 400));
    }

    // A versioned request mirrors its body into headers, and an intermediary may have routed on
    // them: one that disagrees is refused before its class is asked or it is run.
    const refusedHeaders = headerRefusal(body, request.headers);
    if (refusedHeaders !== undefined) return callers.refusing(actor, json(refusedHeaders, 400));

    // Metered AFTER the class is known and BEFORE the tool runs. It cannot move above the
    // parse — the class comes out of the body — and an unauthenticated caller never reaches it,
    // so a token nobody issued cannot spend an actor's allowance.
    const { charge, refused } = await callers.spend(actor, server.classify(body));
    if (refused !== undefined) return refused;

    const caller: McpCaller = {
      actor,
      scopes: resolved.scopes,
      ...(resolved.role !== undefined ? { role: resolved.role } : {}),
    };
    return { body, caller, charge };
  };

  return {
    method: 'POST',
    path,
    limits,
    rateLimitClass: (body) => server.classify(body),
    ...(oauth === undefined
      ? {}
      : {
          protectedResource: {
            paths: metadataPaths(path),
            document: (origin: string) =>
              protectedResourceMetadata(oauth, resourceUrl(oauth, origin, path), scopes),
          },
        }),

    async handle(request: Request, seen?: McpRequestOrigin): Promise<Response> {
      const admitted = await admit(request, seen).catch((error: unknown) => {
        // The next request looks all of it up again, the token and what is left of each limit: an outage
        // in here may tell the agent that nothing ran.
        throw metBeforeWork(error);
      });
      if (admitted instanceof Response) return admitted;
      const { body, caller, charge } = admitted;
      // The wire named, so a refusal that tells the client where to resend names THIS mount and
      // not a spelled `/mcp`.
      const response = await server.handle(body, caller, { transport: 'http', path });
      // A notification has no response. 202 with an empty body is the MCP-correct answer.
      if (response === null) {
        return charge(new Response(null, { status: 202, headers: NO_STORE_HEADERS }));
      }
      // JSON-RPC errors are 200s: the transport succeeded, the call did not. A malformed envelope,
      // an unserved version and a modern unknown method are the HTTP-level ones.
      const answered = answerIn(revisionOf(request.headers), response);
      return charge(json(answered, httpStatusOf(body, response)));
    },
  };
}

/** `Authorization: Bearer <token>`, the only accepted form. No query-string tokens. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * A token-authenticated MCP caller is ALWAYS `kind: 'agent'`, never the human the token
 * belongs to. Enforced here rather than trusted from `resolveToken`, so a policy that says
 * "agents may not do this" cannot be bypassed by an app handing back a user actor.
 */
export function isAgentActor(actor: Actor): boolean {
  return (actor as { kind?: unknown }).kind === 'agent';
}
