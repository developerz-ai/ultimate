// Single responsibility: verifying a JWT's signature against a provider's published JWKS.
// `crypto.subtle` covers RS256 and ES256, so this costs no dependency.
//
// It exists because the OIDC Core 3.1.3.7 exemption — "a token fetched over TLS straight from the
// token endpoint needs no signature check" — holds for exactly one channel, and IdP-initiated
// login, `response_mode=form_post`, back-channel logout and token exchange are all not it. On any
// of those, an unverified JWT with the right `iss`, `aud` and a victim's `sub` is a full account
// takeover with no credential, so a signature check has to exist before those doors are opened.

import type { Clock, Scheduler } from '@ultimat3/core';
import {
  generationFence,
  isFixShellSafe,
  isJsonObject,
  liveClock,
  logger,
  renderFixLiteral,
  renderFixShellArg,
  renderThrowable,
  runToCompletion,
  singleFlight,
} from '@ultimat3/core';
import { outboundResponse } from '@ultimat3/core/outbound';
import { decodeJwtSegment } from './json';
import type { OAuthProvider } from './oauth';
import { oauthExchangeFailed, oauthTokenInvalid } from './oauth-errors';
import type { OAuthFetch } from './oauth-exchange';
import { assertFiniteAuthCount } from './policy-numbers';
import { base64UrlBytes } from './tokens';

/**
 * The two asymmetric algorithms every OP in practice signs with. `HS256` is deliberately absent
 * and so is `none`: a symmetric algorithm verified against a *public* key set is the classic
 * algorithm-confusion forgery, and refusing the header value is how it stays unreachable.
 */
export type JwtAlgorithm = 'RS256' | 'ES256';

const SUPPORTED_ALGORITHMS: readonly string[] = ['RS256', 'ES256'];

export interface JwtHeader {
  readonly alg: JwtAlgorithm;
  readonly kid: string | null;
}

/** What a signature check needs: one key, for one `kid`, for one algorithm. */
export interface JwksKeySource {
  keyFor(kid: string | null, alg: JwtAlgorithm): Promise<CryptoKey>;
}

/**
 * How a caller declares where its trust comes from. `'token-endpoint-tls'` is the OIDC exemption,
 * spelled out rather than defaulted: a call site that never names its channel is a call site that
 * silently inherited "unverified" when somebody added a second way in.
 */
export type IdTokenKeys = 'token-endpoint-tls' | JwksKeySource;

/** Short enough that a rotated key set is picked up on its own; a new `kid` refreshes early. */
export const DEFAULT_JWKS_TTL_MS = 10 * 60 * 1000;

/**
 * How long past its TTL a key already held still answers while the key set cannot be read. An IdP
 * outage otherwise ends every login with the verifying key in memory. Past it, the refusal: a key
 * may have been withdrawn during the outage, and nothing here can tell.
 */
export const JWKS_STALE_IF_ERROR_MS = 60 * 60 * 1000;

/** No fetch this soon after a failed one, on either path: an outage costs no request per token. */
export const JWKS_FAILURE_COOLDOWN_MS = 30 * 1000;

/** One client is one key set, so the flight has exactly one key and its name is never read. */
const REFRESH_KEY = 'jwks';

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * How much longer than the TRANSPORT's own bound one refresh may hold the shared slot, before a
 * later caller is allowed to start its own instead of joining it.
 *
 * Derived from `timeoutMs` rather than a second unrelated number, because the two answer the same
 * question at two layers: `timeoutMs` is the network leg (`AbortSignal.timeout` below), and
 * everything after it — reading the body, importing one `CryptoKey` per published JWK — is local
 * work on the same budget. Doubling gives that second half as much wall clock as the first, so a
 * slow-but-healthy refresh is never evicted, while a `fetch` that IGNORES its signal (which
 * `options.fetch` is app-supplied and free to do) is let go of at twice its own stated bound.
 */
const JWKS_DEADLINE_FACTOR = 2;

export interface JwksClientOptions {
  /** Named in every refusal this client throws. */
  readonly provider: string;
  readonly jwksUri: string;
  /** Injected in tests; production uses the global. */
  readonly fetch?: OAuthFetch | undefined;
  /** No `Date.now()` in this package: the cache's age is measured against this. */
  readonly clock?: Clock | undefined;
  readonly ttlMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /** Injected so the refresh deadline is provable without a test waiting one out. */
  readonly schedule?: Scheduler | undefined;
}

const importParams = (alg: JwtAlgorithm): RsaHashedImportParams | EcKeyImportParams =>
  alg === 'RS256'
    ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
    : { name: 'ECDSA', namedCurve: 'P-256' };

const verifyParams = (alg: JwtAlgorithm): AlgorithmIdentifier | EcdsaParams =>
  alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' };

/** A JWT header is attacker-supplied, so an unreadable one is `null` and never an exception. */
export function decodeJwtHeader(segment: string): JwtHeader | null {
  const parsed = decodeJwtSegment(segment);
  if (parsed === null) return null;
  const alg = parsed['alg'];
  if (typeof alg !== 'string' || !SUPPORTED_ALGORITHMS.includes(alg)) return null;
  const kid = parsed['kid'];
  return { alg: alg as JwtAlgorithm, kid: typeof kid === 'string' && kid !== '' ? kid : null };
}

/** A key set entry the import understood. `kty` decides which algorithm it can ever verify. */
const algorithmOf = (jwk: Record<string, unknown>): JwtAlgorithm | null => {
  const alg = jwk['alg'];
  if (alg === 'RS256' || alg === 'ES256') return alg;
  if (jwk['kty'] === 'RSA') return 'RS256';
  if (jwk['kty'] === 'EC' && jwk['crv'] === 'P-256') return 'ES256';
  return null;
};

/** Where a key published with no `kid` is filed: no name a token could mean starts with NUL. */
const KID_LESS = '\u0000';

/**
 * Caches by `kid` with a TTL, and refetches once when a token names a `kid` the cache has never
 * seen — which is what makes a key rotation heal itself instead of failing every login until the
 * TTL runs out. One refetch, not one per token: an unknown `kid` an attacker invents must not
 * become an unbounded outbound request per attempt, so the refresh is rate-limited by the same
 * TTL as the ordinary one. A failed fetch is rated too (`JWKS_FAILURE_COOLDOWN_MS`), and leaves a
 * key already held answering for `JWKS_STALE_IF_ERROR_MS`.
 */
export function jwksClient(options: JwksClientOptions): JwksKeySource {
  const clock = options.clock ?? liveClock;
  const ttlMs = options.ttlMs ?? DEFAULT_JWKS_TTL_MS;
  assertFiniteAuthCount(
    'jwks.ttlMs',
    ttlMs,
    '`now >= fetchedAt + NaN` is false, so the key set is never stale and a rotation is never refetched — every login against the new kid fails until the process restarts',
    1,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertFiniteAuthCount(
    'jwks.timeoutMs',
    timeoutMs,
    'AbortSignal.timeout throws a bare TypeError on it, several frames below the option that set it, and the single-flight deadline derived from it goes with it',
    1,
  );
  let keys = new Map<string, CryptoKey>();
  let fetchedAtMs = Number.NEGATIVE_INFINITY;
  // When the last UNKNOWN-`kid` refresh ran, tracked apart from `fetchedAtMs` because that field
  // is reset by every fetch, ordinary ones included — so gating the early refresh on it would let
  // an attacker's own refresh authorise the next one.
  let lastMissRefreshMs = Number.NEGATIVE_INFINITY;
  // The last failed fetch, kept so a caller inside the cooldown gets its refusal without a request.
  let lastFailure: { readonly atMs: number; readonly error: unknown } | null = null;
  let staleAnnounced = false;
  // Two refreshes can overlap once the deadline below can evict one, and BOTH end by installing
  // what they read. Without this, the later-settling of the two wins — so a refresh the client
  // already gave up on could drop a pre-rotation key set on top of the live one, and every login
  // against the new `kid` would start missing again. Read, never `guard`: a superseded refresh is
  // still the honest answer for the callers holding it, and only the shared cache is fenced.
  const fence = generationFence('the published jwks key set');
  // All three refusals below put this URI in a COMMAND position, and it came out of the ISSUER's
  // own discovery document — `jwks_uri` is remote text, and `new URL()` keeps `$`, `(`, `)` and a
  // backtick in a path. `renderFixLiteral` is the wrong tool here, because its double quotes leave
  // `$(…)` live. Same screen, same reason, as `oauth-discovery.ts`'s `target`.
  //
  // The whole line degrades rather than the value alone: a PLACEHOLDER is honest text and is not a
  // runnable command — `curl -sS -m 5 <the provider jwks_uri>` is read by a shell as a redirection
  // from a file called `the`, so the one instruction the reader was handed fails, which is axiom 4
  // inverted. `isFixShellSafe` is the predicate `renderFixShellArg` is itself built on, so the two
  // cannot disagree about which URIs travel.
  const spellable = isFixShellSafe(options.jwksUri);
  const probe = renderFixShellArg(options.jwksUri, '<the provider jwks_uri>');
  /** `curl` when the URI survives being read verbatim, prose naming what to fetch when it does not. */
  const readTheKeySet = (tail: string): string =>
    spellable
      ? `curl -sS -m 5 ${probe}${tail}`
      : `fetch the jwks_uri from ${options.provider}'s discovery document by hand — this one carries shell syntax, so no pasteable command can name it${tail}`;

  const fetchKeys = async (): Promise<Map<string, CryptoKey>> => {
    const issued = fence.bump();
    const doFetch: OAuthFetch =
      options.fetch ??
      ((input, init) => globalThis.fetch(input, { ...init, signal: init.signal ?? null }));
    let response: Response;
    try {
      // Through core's `outbound()`: `timeoutMs` bounds the whole call, the ambient request's signal
      // ends it, a GET's 5xx is retried inside that bound (a POST never is), a 3xx is never followed.
      response = await outboundResponse(
        {
          url: options.jwksUri,
          vendor: options.provider,
          dial: 'named',
          deadlineMs: timeoutMs,
          // One attempt: this file's own fence and cooldown are its retry discipline (one fetch per
          // outage), and a login waiting on a key must not wait out a backoff.
          retry: { attempts: 1, base: 0, max: 0, jitter: 'none' },
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        { fetch: doFetch },
      );
    } catch (error) {
      throw oauthExchangeFailed({
        provider: options.provider,
        stage: 'jwks',
        // `renderThrowable`: this catch is the last frame that can still answer with a code, and
        // the `kid` that got here came out of an attacker-supplied JWT header.
        detail: renderThrowable(error),
        fix: readTheKeySet(''),
      });
    }
    if (!response.ok) {
      throw oauthExchangeFailed({
        provider: options.provider,
        stage: 'jwks',
        detail: 'the key set could not be read, so no signature can be checked',
        status: response.status,
        fix: readTheKeySet(''),
      });
    }
    const body: unknown = await response.json().catch(() => undefined);
    const entries = isJsonObject(body) && Array.isArray(body['keys']) ? body['keys'] : [];
    const next = new Map<string, CryptoKey>();
    for (const entry of entries) {
      if (!isJsonObject(entry)) continue;
      const alg = algorithmOf(entry);
      const kid = entry['kid'];
      const named = typeof kid === 'string' && kid !== '';
      // RFC 7517: `kid` is optional. An absent one is filed by position, so two such keys stay two
      // and `lookup` sees the ambiguity; a present one that is no name is a malformed entry.
      if (alg === null || (kid !== undefined && !named)) continue;
      // A key the runtime cannot import is skipped rather than fatal: one malformed entry in a
      // published set must not take down every login the other keys would still have verified.
      const key = await crypto.subtle
        .importKey('jwk', entry as JsonWebKey, importParams(alg), false, ['verify'])
        .catch(() => null);
      if (key !== null) next.set(`${named ? kid : `${KID_LESS}${next.size}`}:${alg}`, key);
    }
    // A 200 with nothing importable in it is a failed fetch, not a rotation to zero keys. Adopted,
    // it replaced a working cache with an empty one stamped fresh for a whole TTL.
    if (next.size === 0) {
      throw oauthExchangeFailed({
        provider: options.provider,
        stage: 'jwks',
        detail: 'the key set held no key this runtime can import, so the cached keys were kept',
        status: response.status,
        fix: readTheKeySet(''),
      });
    }
    if (fence.generation() === issued) {
      keys = next;
      fetchedAtMs = clock.now().getTime();
    }
    return next;
  };

  // One in-flight refresh shared by every concurrent caller: a cold cache under load is otherwise
  // one outbound request per request in flight, against the IdP, at exactly the worst moment.
  //
  // The deadline is why this is `@ultimat3/core`'s and not a local `inflight ??=`. A refresh that
  // never settles used to hold the slot for the life of the process, and every later caller joined
  // a promise nothing would resolve — `AbortSignal.timeout` bounds only the DEFAULT transport, and
  // `options.fetch` is the app's. Eviction frees the KEY and nothing else: the wedged refresh keeps
  // running, its own callers keep their promise, and the fence above stops its late answer from
  // landing in the cache. So the worst case is one duplicate JWKS fetch, never a failed
  // verification — which is what makes a deadline here a fix rather than a risk.
  const flight = singleFlight({
    deadlineMs: timeoutMs * JWKS_DEADLINE_FACTOR,
    schedule: options.schedule,
  });

  // To its end whatever the first caller does (`timeoutMs` bounds it): the callers that joined share
  // it, so one request that hung up would fail them all and start the cooldown for everybody else.
  const load = async (): Promise<Map<string, CryptoKey>> =>
    await flight.run(REFRESH_KEY, () => runToCompletion(fetchKeys));

  const lookup = (current: Map<string, CryptoKey>, kid: string | null, alg: JwtAlgorithm) => {
    // A token naming a `kid` needs that key: its text is the caller's, so it never spells a filing.
    if (kid !== null)
      return kid.startsWith(KID_LESS) ? null : (current.get(`${kid}:${alg}`) ?? null);
    // No `kid`: unambiguous only when the set holds exactly one key for this algorithm.
    const matches = [...current.entries()].filter(([id]) => id.endsWith(`:${alg}`));
    return matches.length === 1 ? (matches[0]?.[1] ?? null) : null;
  };

  return {
    async keyFor(kid, alg) {
      const nowMs = clock.now().getTime();
      let current = keys;
      const known = lookup(current, kid, alg) !== null;
      const stale = nowMs >= fetchedAtMs + ttlMs;
      // A `kid` is read out of the attacker-supplied JWT header BEFORE any signature check
      // (`verifyJwtSignature`), and `hooks.authenticate` funnels a bearer token through it — so an
      // unauthenticated caller picks this branch. Unrated, one forged token was one outbound
      // request to the IdP, which then blocks this app's egress and takes every real login with
      // it, on the IdP's unblock timeline rather than a restart; and the framework's own limiter
      // cannot shed it, because `auth` is pipeline stage 6 and `rate-limit` is stage 7. So the
      // early refresh is rate-limited by the same TTL as the ordinary one — which is what the
      // docstring above always promised. Set BEFORE the await so concurrent callers that pass the
      // gate together still coalesce into the one shared refresh.
      const cooling = lastFailure !== null && nowMs < lastFailure.atMs + JWKS_FAILURE_COOLDOWN_MS;
      const earlyRefresh = !known && !stale && !cooling && nowMs >= lastMissRefreshMs + ttlMs;
      const missGateWas = lastMissRefreshMs;
      if (earlyRefresh) lastMissRefreshMs = nowMs;
      let failure = cooling ? lastFailure : null;
      if (!cooling && (stale || earlyRefresh)) {
        try {
          current = await load();
          lastFailure = null;
        } catch (error) {
          // Every joiner of one failed fetch lands here holding the same error: one announcement.
          if (lastFailure?.error !== error) staleAnnounced = false;
          failure = { atMs: clock.now().getTime(), error };
          lastFailure = failure;
          // A fetch that read nothing proved nothing about this `kid`. The cooldown rates failures,
          // so the gate is given back, or a rotated key misses for a whole TTL after the issuer heals.
          if (earlyRefresh) lastMissRefreshMs = missGateWas;
        }
      }
      const key = lookup(current, kid, alg);
      if (failure !== null) {
        // Measured from the set's own age, so a flapping issuer cannot extend the window by failing
        // again: a key this old is refused however recently the last fetch was tried.
        const usable =
          key !== null && (!stale || nowMs < fetchedAtMs + ttlMs + JWKS_STALE_IF_ERROR_MS);
        if (!usable) throw failure.error;
        // Once per failed fetch, not per token: an outage at login volume is one line per cooldown.
        if (stale && !staleAnnounced) {
          staleAnnounced = true;
          logger.warn('auth.jwks.stale_served', {
            provider: options.provider,
            staleForMs: nowMs - (fetchedAtMs + ttlMs),
          });
        }
        return key;
      }
      if (key === null) {
        throw oauthTokenInvalid(
          options.provider,
          `no ${alg} key in the published set matches this token's kid`,
          readTheKeySet('   # then confirm the token was signed by this issuer'),
        );
      }
      return key;
    },
  };
}

const clients = new Map<string, JwksKeySource>();

/**
 * The provider's own key set. The DEFAULT client is built once per provider id — memoised because
 * the cache is the point: a client rebuilt per request refetches the key set per request.
 *
 * A caller that SUPPLIES options gets a client built with them, and is not served the memo. The
 * memo was keyed on the provider id alone, so the second caller's `fetch`, `clock`, `ttlMs` and
 * `timeoutMs` were silently discarded: an app pinning a corporate egress proxy got it only if it
 * happened to call first, and nothing said otherwise. That is the `jobs.driver` shape — a key read
 * once and thereafter ignored — except the value quietly substituted here is a network path.
 *
 * Not cached by option identity, deliberately: `fetch` and `clock` are functions and objects, so
 * any canonical key over them either collides (two different proxies, one entry) or never hits.
 * A bespoke client is a bespoke client; `jwksClient` is what it is, and its own cache still
 * works for as long as the caller holds it.
 */
export function providerJwks(
  provider: OAuthProvider,
  options?: Omit<JwksClientOptions, 'provider' | 'jwksUri'>,
): JwksKeySource {
  if (provider.jwksUri === null) {
    throw oauthTokenInvalid(
      provider.id,
      'this provider publishes no jwks_uri, so an id token from it can only be trusted on the token endpoint',
      `registerOAuthProvider({ id: ${renderFixLiteral(provider.id, "'<id>'")}, jwksUri: '<the provider jwks_uri>', ... })   // or read its id token only through exchangeOAuthCode()`,
    );
  }
  const bespoke = options !== undefined && Object.keys(options).length > 0;
  const existing = bespoke ? undefined : clients.get(provider.id);
  if (existing !== undefined) return existing;
  const client = jwksClient({ ...options, provider: provider.id, jwksUri: provider.jwksUri });
  if (!bespoke) clients.set(provider.id, client);
  return client;
}

/**
 * `false` for every way a token can fail to be this key set's: a malformed header, an algorithm
 * that is not one of the two asymmetric ones, an unreadable signature, a signature that does not
 * verify. A missing key throws — that is a configuration answer, not a verdict on the token.
 */
export async function verifyJwtSignature(token: string, keys: JwksKeySource): Promise<boolean> {
  const segments = token.split('.');
  const [headerSegment, payloadSegment, signatureSegment] = segments;
  if (
    segments.length !== 3 ||
    headerSegment === undefined ||
    payloadSegment === undefined ||
    signatureSegment === undefined
  ) {
    return false;
  }
  const header = decodeJwtHeader(headerSegment);
  if (header === null) return false;
  const signature = base64UrlBytes(signatureSegment);
  if (signature === null || signature.length === 0) return false;
  const key = await keys.keyFor(header.kid, header.alg);
  const signed = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`);
  return await crypto.subtle.verify(verifyParams(header.alg), key, signature, signed);
}
