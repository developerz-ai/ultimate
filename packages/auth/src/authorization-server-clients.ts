// Single responsibility: who a `client_id` is — a registered client from the store, or an https
// URL whose metadata document (MCP 2025-11-25) is fetched via `outbound({ dial: 'public' })`,
// size-capped, metered per caller, cached oldest-first — and proving a confidential one's secret.
// The secret is hashed at rest and compared hash to hash in constant time, never with `===`.

import {
  classifyThrown,
  isJsonObject,
  logger,
  runToCompletion,
  stringField,
  timingSafeEqual,
} from '@ultimat3/core';
import { outbound } from '@ultimat3/core/outbound';
import type { ResolvedAuthServerConfig } from './authorization-server-config';
import { type ClientListField, clientInvalid } from './authorization-server-errors';
import {
  type AuthServerClient,
  type AuthServerGrant,
  type ClientAuthMethod,
  DYNAMIC_CLIENT_PREFIX,
} from './authorization-server-types';
import { ipKey } from './rate-limit';
import { randomToken, sha256Hex } from './tokens';

/** A metadata document is a few hundred bytes; 5 KiB is RFC 7591 metadata with room to spare. */
export const CLIENT_METADATA_MAX_BYTES = 5 * 1024;
const CLIENT_METADATA_TTL_MS = 5 * 60 * 1000;
/** No fetch this soon after one that failed: long enough to rate an outage, short enough to heal. */
const CLIENT_METADATA_COOLDOWN_MS = 30 * 1000;
/**
 * How long past its TTL the last document read still names its client while its host cannot be read.
 * `invalid_client` tells a client to forget its registration, which its host's outage is no reason
 * for. Past it, unknown: a document may have been withdrawn meanwhile, and nothing here can tell.
 */
const CLIENT_METADATA_STALE_IF_ERROR_MS = 60 * 60 * 1000;
const CLIENT_METADATA_CACHE_MAX = 1_000;
/**
 * One attempt: a document that failed is an unknown client NOW, and the person on the consent page
 * is waiting. A retry would also multiply every metered fetch by the vendor's attempt count.
 */
const ONE_ATTEMPT = Object.freeze({ attempts: 1, base: 0, max: 0, jitter: 'none' as const });
/**
 * The bucket every fetch naming no caller shares: leaving `callerKey` out is metered, never free —
 * one key for all of them, so an unkeyed consent page is throttled as one caller.
 */
const UNKEYED_CALLER = 'unkeyed';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * https anywhere, http only on loopback (RFC 8252 §7.3), never a fragment (RFC 6749 §3.1.2), never
 * whitespace: the URL parser would strip or encode it, so the byte-for-byte match could not hold,
 * and the Postgres store space-joins the list — a space would split one URI into two.
 */
export function isRedirectUri(value: string): boolean {
  if (/\s/.test(value)) return false;
  const url = URL.parse(value);
  if (url === null || url.hash !== '' || value.includes('#')) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
}

const isMetadataClientId = (clientId: string): boolean => {
  const url = URL.parse(clientId);
  return url !== null && url.protocol === 'https:' && url.pathname !== '/' && url.hash === '';
};

const strings = (value: unknown): readonly string[] | null =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;

/** A client, or none, with the reason where it is one to tell: what its own public document says. */
export type FoundClient =
  { readonly client: AuthServerClient } | { readonly client: null; readonly why?: string };

const UNKNOWN: FoundClient = Object.freeze({ client: null });

/** The shape of a registered method. Anything else in a document is a stranger's text. */
const METHOD_NAME = /^[a-z0-9_]{1,40}$/;
const MAX_METHODS_NAMED = 3;

/**
 * The methods a document says its client has, `null` where it contradicts itself. The list decides
 * (the client ID metadata document draft, OpenID RP Metadata Choices): `token_endpoint_auth_method`
 * beside it is the one the client would rather use, and alone it is the only one. Neither is `none`.
 */
function offeredMethods(body: Readonly<Record<string, unknown>>): readonly string[] | null {
  const preferred = body['token_endpoint_auth_method'];
  const supported = body['token_endpoint_auth_methods_supported'];
  if (preferred !== undefined && typeof preferred !== 'string') return null;
  // A shared secret for a public document is no secret, whatever else the client has.
  if (preferred?.startsWith('client_secret_')) return [preferred];
  if (supported === undefined) return [preferred ?? 'none'];
  const listed = strings(supported);
  return listed === null || (preferred !== undefined && !listed.includes(preferred))
    ? null
    : listed;
}

/** Shown on the consent page and sent as an `error_description`: only method names are repeated. */
function methodsRefused(offered: readonly string[]): FoundClient {
  const named = offered.filter((method) => METHOD_NAME.test(method)).slice(0, MAX_METHODS_NAMED);
  const methods = named.length === 0 ? 'a method this server does not know' : named.join(', ');
  return {
    client: null,
    why: `the client's metadata document asks to authenticate by ${methods}, which this server does not take from such a client. The method it takes is none, with PKCE, in token_endpoint_auth_methods_supported`,
  };
}

/** The document, read as a public client or not at all. A secret in it would be published. */
function clientFromDocument(clientId: string, body: unknown, at: Date): FoundClient {
  if (!isJsonObject(body) || body['client_id'] !== clientId) return UNKNOWN;
  const redirects = strings(body['redirect_uris']);
  if (redirects === null || redirects.length === 0 || !redirects.every(isRedirectUri))
    return UNKNOWN;
  const offered = offeredMethods(body);
  if (offered === null) return UNKNOWN;
  if (!offered.includes('none')) return methodsRefused(offered);
  const name = body['client_name'];
  const host = new URL(clientId).host;
  return {
    client: {
      clientId,
      name: typeof name === 'string' && name !== '' ? name : host,
      secretHash: null,
      authMethod: 'none',
      redirectUris: redirects,
      grantTypes: ['authorization_code', 'refresh_token'],
      scopes: [],
      resources: [],
      createdAt: at,
      host,
    },
  };
}

export interface ClientDirectory {
  /**
   * Every metadata fetch is metered through `config.limiter`: an unauthenticated request naming
   * `https://<anyone>/<path>` would otherwise be one outbound GET per path. `callerKey` (the
   * caller's address) names the bucket, keyed by its network (`ipKey`); absent, every unkeyed
   * fetch shares ONE bucket. Rejects with `X_ACCOUNT_LOCKED` once the bucket is over the limit.
   */
  find(clientId: string, callerKey?: string): Promise<FoundClient>;
}

interface HeldClient {
  readonly found: FoundClient;
  /** When the document it came from was read. A read that failed since does not move it. */
  readonly readAtMs: number;
  /** No fetch before this. */
  readonly untilMs: number;
}

export function clientDirectory(config: ResolvedAuthServerConfig): ClientDirectory {
  const cache = new Map<string, HeldClient>();
  /** Misses in flight, by client id: concurrent reads of one uncached document share one GET. */
  const inflight = new Map<string, Promise<FoundClient>>();
  const now = (): number => config.clock.now().getTime();

  function fetchShared(clientId: string, callerKey: string | undefined): Promise<FoundClient> {
    const hit = cache.get(clientId);
    if (hit !== undefined && hit.untilMs > now()) return Promise.resolve(hit.found);
    const joined = inflight.get(clientId);
    // A shared read rejects for its own caller alone, its spent bucket or its hang-up before the
    // fetch began, so whoever joined it asks again on their own account. The slot is free by then.
    if (joined !== undefined) return joined.catch(() => fetchShared(clientId, callerKey));
    const started = fetchMetered(clientId, callerKey).finally(() => inflight.delete(clientId));
    inflight.set(clientId, started);
    return started;
  }

  async function fetchMetered(
    clientId: string,
    callerKey: string | undefined,
  ): Promise<FoundClient> {
    // The caller's network, never its address: a /64 is one subscriber's (as `login` keys).
    const bucket = callerKey === undefined ? UNKEYED_CALLER : ipKey(callerKey);
    await config.limiter.reserve(`oauth-client-metadata:${bucket}`);
    const found = await readDocument(clientId);
    const nowMs = now();
    if (found !== undefined) {
      return hold(clientId, { found, readAtMs: nowMs, untilMs: nowMs + CLIENT_METADATA_TTL_MS });
    }
    const held = cache.get(clientId);
    const untilMs = nowMs + CLIENT_METADATA_COOLDOWN_MS;
    const keptUntilMs =
      (held?.readAtMs ?? nowMs) + CLIENT_METADATA_TTL_MS + CLIENT_METADATA_STALE_IF_ERROR_MS;
    return hold(
      clientId,
      held !== undefined && nowMs < keptUntilMs
        ? { ...held, untilMs }
        : { found: UNKNOWN, readAtMs: nowMs, untilMs },
    );
  }

  /**
   * The client its document names, or none where the host answered with none, `undefined` where the
   * host could not be read, which says nothing about the client. To its end whatever the first caller
   * does (`deadlineMs` bounds it): one person closing the consent page must not end everybody's read.
   */
  async function readDocument(clientId: string): Promise<FoundClient | undefined> {
    try {
      const answer = await runToCompletion(() =>
        outbound(
          {
            url: clientId,
            vendor: 'oauth-client-metadata',
            dial: 'public',
            deadlineMs: 5_000,
            maxBytes: CLIENT_METADATA_MAX_BYTES,
            redirect: 'error',
            headers: { accept: 'application/json' },
            retry: ONE_ATTEMPT,
          },
          { fetch: config.fetch, resolve: config.resolveHost },
        ),
      );
      return answer.status === 200
        ? clientFromDocument(clientId, JSON.parse(answer.text()), config.clock.now())
        : UNKNOWN;
    } catch (error) {
      // An unreachable, oversized or private-address document is an unknown client: the consent
      // page shows the refusal and nothing redirects. The code, never the message — it names a host.
      const code = stringField(error, 'code');
      logger.warn('auth.server.client_metadata_unreadable', code === undefined ? {} : { code });
      const retry = classifyThrown(error);
      return retry === 'retryable' || retry === 'retry-after' ? undefined : UNKNOWN;
    }
  }

  function hold(clientId: string, held: HeldClient): FoundClient {
    // Oldest first: a Map iterates in insertion order, so re-inserting keeps the order honest.
    cache.delete(clientId);
    const oldest = cache.keys().next();
    if (cache.size >= CLIENT_METADATA_CACHE_MAX && oldest.done !== true) cache.delete(oldest.value);
    cache.set(clientId, held);
    return held.found;
  }

  return {
    find: async (clientId, callerKey) =>
      isMetadataClientId(clientId)
        ? fetchShared(clientId, callerKey)
        : { client: await config.store.getClient(clientId) },
  };
}

export interface RegisterClientInput {
  readonly name: string;
  /** `'none'` (default) is public: PKCE only. A secret method is a confidential client. */
  readonly authMethod?: ClientAuthMethod | undefined;
  readonly redirectUris?: readonly string[] | undefined;
  readonly grantTypes?: readonly AuthServerGrant[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly resources?: readonly string[] | undefined;
}

export interface RegisteredClient {
  readonly client: AuthServerClient;
  /** Shown ONCE, to whoever registered. Only its hash is stored. `null` for a public client. */
  readonly clientSecret: string | null;
}

/**
 * What every registration must pass, whoever registers: each list value is ONE non-empty,
 * whitespace-free string, or the space-joined store reads it back as a different list. The route
 * screens the wire first and answers RFC 7591 errors; an app's `registerClient` meets this one.
 */
function screenLists(input: RegisterClientInput): void {
  const lists: readonly (readonly [ClientListField, readonly string[] | undefined])[] = [
    ['redirectUris', input.redirectUris],
    ['grantTypes', input.grantTypes],
    ['scopes', input.scopes],
    ['resources', input.resources],
  ];
  for (const [field, values] of lists) {
    const bad = values?.find((value) => value === '' || /\s/.test(value));
    if (bad !== undefined) throw clientInvalid(field, bad);
  }
}

/**
 * Screened here, before the secret is minted or the row written, for every caller alike. `dynamic`
 * is the registration route's alone: its `DYNAMIC_CLIENT_PREFIX` id is what `purge` may reap.
 */
export async function storeClient(
  config: ResolvedAuthServerConfig,
  input: RegisterClientInput,
  dynamic = false,
): Promise<RegisteredClient> {
  screenLists(input);
  const method = input.authMethod ?? 'none';
  const clientSecret = method === 'none' ? null : randomToken(32);
  const client: AuthServerClient = {
    clientId: `${dynamic ? DYNAMIC_CLIENT_PREFIX : 'c_'}${randomToken(16)}`,
    name: input.name,
    secretHash: clientSecret === null ? null : sha256Hex(clientSecret),
    authMethod: method,
    redirectUris: [...(input.redirectUris ?? [])],
    grantTypes: [...(input.grantTypes ?? ['authorization_code', 'refresh_token'])],
    scopes: [...(input.scopes ?? [])],
    resources: [...(input.resources ?? [])],
    createdAt: config.clock.now(),
  };
  await config.store.putClient(client);
  return { client, clientSecret };
}

/** What a token request presented about the client, and how. */
export interface ClientCredentials {
  readonly clientId: string;
  readonly secret: string | null;
  /** The RFC 6749 §2.3.1 method the request used: the header, the body, or no secret at all. */
  readonly method: ClientAuthMethod;
}

/**
 * A public client presents no secret; a confidential one must, by the method it registered
 * (RFC 7591 `token_endpoint_auth_method`), and it must match.
 */
export function clientAuthenticates(
  client: AuthServerClient,
  presented: ClientCredentials,
): boolean {
  if (client.secretHash === null) return presented.secret === null;
  if (presented.secret === null || presented.method !== client.authMethod) return false;
  return timingSafeEqual(sha256Hex(presented.secret), client.secretHash);
}
