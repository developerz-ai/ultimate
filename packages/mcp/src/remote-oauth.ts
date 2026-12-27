/**
 * `mcpOAuthClient()` — this app authorising to ANOTHER server's MCP endpoint per the MCP auth spec:
 * RFC 9728 then RFC 8414 discovery, a client ID metadata document as `client_id`, PKCE S256
 * (`@ultimat3/auth`'s `pkcePair`) and RFC 8707 `resource` in both legs.
 */

import { pkcePair, randomToken } from '@ultimat3/auth';
import { isJsonObject, timingSafeEqual, trimTrailingSlashes } from '@ultimat3/core';
import type { OutboundFetch } from '@ultimat3/core/outbound';
import { outboundResponse } from '@ultimat3/core/outbound';
import { McpRemoteRefusedError } from './remote-errors';

export interface McpOAuthClientOptions {
  /**
   * The client's id: the HTTPS URL its metadata document is served at (serve `metadata()` there),
   * or an id the authorization server issued when this app was registered by hand.
   */
  readonly clientId: string;
  /** Shown to the person on the consent screen. */
  readonly clientName: string;
  /** This app's callback; listed in the metadata document. */
  readonly redirectUri: string;
  /** Asked for when given; else what the server's metadata lists as supported, if anything. */
  readonly scopes?: readonly string[];
  readonly dial?: 'public' | 'named';
  readonly deadlineMs?: number;
  readonly fetch?: OutboundFetch;
}

/** Everything the callback needs — keep it server-side (a sealed cookie, a row), never in a URL. */
export interface McpOAuthHandshake {
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  /** The MCP server's URL: RFC 8707's `resource`, sent in both legs. */
  readonly resource: string;
  readonly tokenEndpoint: string;
  /**
   * Where a token is revoked (RFC 7009), when the server's metadata names an `https:` URL for it. The
   * server's own word, like `tokenEndpoint`: check its host before you send a token there.
   */
  readonly revocationEndpoint?: string;
  /** The authorization server the person was sent to. Absent in one an earlier release made. */
  readonly issuer?: string;
  /** That server's metadata promises RFC 9207's `iss` on every callback. */
  readonly issRequired?: boolean;
}

export interface McpOAuthStart {
  /** Where to send the person. */
  readonly authorizeUrl: string;
  readonly handshake: McpOAuthHandshake;
}

export interface McpOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  /** Seconds, as the server said; the app stamps its own clock on it. */
  readonly expiresIn: number | null;
}

export interface McpOAuthClient {
  /** The client ID metadata document — serve it, as JSON, at `clientId`. */
  metadata(): Readonly<Record<string, unknown>>;
  begin(serverUrl: string): Promise<McpOAuthStart>;
  exchange(
    handshake: McpOAuthHandshake,
    callback: { readonly code: string; readonly state: string },
    /** Who answered: the callback's `iss`, `null` when it has none. Left out, it is not judged. */
    from?: { readonly iss: string | null },
  ): Promise<McpOAuthTokens>;
  refresh(
    handshake: Pick<McpOAuthHandshake, 'resource' | 'tokenEndpoint'>,
    refreshToken: string,
  ): Promise<McpOAuthTokens>;
}

const DEFAULT_DEADLINE_MS = 10_000;

/**
 * Whether a callback comes from the authorization server the person was sent to, by its `iss`
 * parameter (RFC 9207), `null` when it has none. A server's metadata can name ANOTHER server's
 * authorize page: that one's code would then go to the first one's token endpoint. `exchange` asks
 * this; ask it yourself where something else trades the code.
 */
export function mcpIssuerMatches(
  handshake: Pick<McpOAuthHandshake, 'issuer' | 'issRequired'>,
  iss: string | null,
): boolean {
  if (iss === null) return handshake.issRequired !== true;
  return iss === handshake.issuer;
}

export function mcpOAuthClient(options: McpOAuthClientOptions): McpOAuthClient {
  const refused = (url: string, reason: string, status?: number) =>
    new McpRemoteRefusedError({
      server: 'oauth',
      url,
      reason,
      failure: status === undefined ? 'malformed' : 'status',
      ...(status === undefined ? {} : { status }),
    });

  /** One metadata read: the JSON object, or `undefined` for a 404 (the next candidate is tried). */
  const send = (url: string, init: { method?: 'POST'; body?: URLSearchParams }) =>
    outboundResponse(
      {
        url,
        vendor: 'mcp:oauth',
        dial: options.dial ?? 'public',
        deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
        headers: { accept: 'application/json' },
        ...init,
      },
      options.fetch === undefined ? {} : { fetch: options.fetch },
    );

  /** One metadata read: the JSON object, or `undefined` for a 404 (the next candidate is tried). */
  const getJson = async (url: string): Promise<Record<string, unknown> | undefined> => {
    const answer = await send(url, {});
    if (answer.status === 404) return undefined;
    if (!answer.ok)
      throw refused(url, `answered its metadata with HTTP ${answer.status}`, answer.status);
    const body = parseObject(await answer.text());
    if (body === undefined) throw refused(url, 'answered its metadata with no JSON object');
    return body;
  };

  const firstOf = async (url: string, candidates: readonly string[]) => {
    for (const candidate of candidates) {
      const found = await getJson(candidate);
      if (found !== undefined) return found;
    }
    throw refused(url, `published no metadata at ${candidates.join(' or ')}`);
  };

  const token = async (endpoint: string, form: URLSearchParams): Promise<McpOAuthTokens> => {
    const answer = await send(endpoint, { method: 'POST', body: form });
    if (!answer.ok) {
      // The body is not quoted: a token endpoint echoing its request would echo the code.
      throw refused(
        endpoint,
        `refused the token request with HTTP ${answer.status}`,
        answer.status,
      );
    }
    const body = parseObject(await answer.text());
    const access = body?.['access_token'];
    if (body === undefined || typeof access !== 'string' || access === '') {
      throw refused(endpoint, 'answered the token request with no access_token');
    }
    const refresh = body['refresh_token'];
    const expires = body['expires_in'];
    return {
      accessToken: access,
      refreshToken: typeof refresh === 'string' && refresh !== '' ? refresh : null,
      expiresIn: typeof expires === 'number' && Number.isFinite(expires) ? expires : null,
    };
  };

  return {
    metadata: () => ({
      client_id: options.clientId,
      client_name: options.clientName,
      redirect_uris: [options.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),

    async begin(serverUrl) {
      const resource = urlOf(serverUrl);
      if (resource === null) throw refused(serverUrl, 'is not an absolute URL');
      // Discovery decides where the person consents: over cleartext, whoever sits on the path
      // answers it (RFC 8414 §2 wants https for the issuer; loopback as below).
      if (!secureEndpoint(resource)) throw refused(serverUrl, 'is not an https: URL');
      const prm = await firstOf(serverUrl, wellKnown(resource, 'oauth-protected-resource'));
      // RFC 9728 §3.3: metadata naming another resource is not this server's — a document copied
      // from elsewhere would send the person's consent, and `resource`, to that server's issuer.
      // Absent is tolerated (a lax server), present must be this URL, compared parsed.
      const named = prm['resource'];
      if (named !== undefined && urlOf(named)?.toString() !== resource.toString()) {
        throw refused(serverUrl, 'published resource metadata for another resource');
      }
      const issuer = Array.isArray(prm['authorization_servers'])
        ? prm['authorization_servers'].find((entry) => typeof entry === 'string')
        : undefined;
      if (typeof issuer !== 'string') {
        throw refused(serverUrl, 'names no authorization server in its resource metadata');
      }
      const issuerUrl = urlOf(issuer);
      if (issuerUrl === null)
        throw refused(serverUrl, 'names an authorization server that is no URL');
      if (!secureEndpoint(issuerUrl)) {
        throw refused(serverUrl, 'names an authorization server that is not https:');
      }
      const as = await firstOf(issuer, authServerCandidates(issuerUrl));
      // RFC 8414 §3.3: a document answering for another issuer is not this issuer's.
      if (as['issuer'] !== issuer) throw refused(issuer, 'published metadata for another issuer');
      const authorize = as['authorization_endpoint'];
      const tokenEndpoint = as['token_endpoint'];
      const url = urlOf(authorize);
      const tokenUrl = urlOf(tokenEndpoint);
      if (url === null || tokenUrl === null || typeof tokenEndpoint !== 'string') {
        throw refused(issuer, 'names no authorization_endpoint or token_endpoint URL');
      }
      // The authorize URL is handed to a person as a link: `javascript:`/`data:` would run in the
      // app's origin, and plain `http:` would carry the code over the wire in the clear.
      if (!secureEndpoint(url) || !secureEndpoint(tokenUrl)) {
        throw refused(
          issuer,
          'names an authorization_endpoint or token_endpoint that is not https:',
        );
      }
      const methods = as['code_challenge_methods_supported'];
      if (!Array.isArray(methods) || !methods.includes('S256')) {
        throw refused(issuer, 'does not offer PKCE S256, which an MCP client must use');
      }
      if (
        options.clientId.startsWith('https://') &&
        as['client_id_metadata_document_supported'] !== true
      ) {
        throw refused(issuer, 'does not accept a client ID metadata document');
      }
      const revocation = as['revocation_endpoint'];
      const revocable = typeof revocation === 'string' && urlOf(revocation)?.protocol === 'https:';
      const pkce = pkcePair();
      const state = randomToken(16);
      const scopes = options.scopes ?? stringList(prm['scopes_supported']);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', options.clientId);
      url.searchParams.set('redirect_uri', options.redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', pkce.challenge);
      url.searchParams.set('code_challenge_method', pkce.method);
      url.searchParams.set('resource', resource.toString());
      if (scopes.length > 0) url.searchParams.set('scope', scopes.join(' '));
      return {
        authorizeUrl: url.toString(),
        handshake: {
          state,
          verifier: pkce.verifier,
          redirectUri: options.redirectUri,
          resource: resource.toString(),
          tokenEndpoint,
          ...(revocable ? { revocationEndpoint: revocation } : {}),
          issuer,
          issRequired: as['authorization_response_iss_parameter_supported'] === true,
        },
      };
    },

    exchange(handshake, callback, from) {
      // The one gate between a redirect and a token: a forged callback carries another state.
      if (!timingSafeEqual(handshake.state, callback.state)) {
        return Promise.reject(refused(handshake.tokenEndpoint, 'came back with another state'));
      }
      if (from !== undefined && !mcpIssuerMatches(handshake, from.iss)) {
        const why = 'came back without the issuer the person was sent to';
        return Promise.reject(refused(handshake.tokenEndpoint, why));
      }
      return token(
        handshake.tokenEndpoint,
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: callback.code,
          redirect_uri: handshake.redirectUri,
          client_id: options.clientId,
          code_verifier: handshake.verifier,
          resource: handshake.resource,
        }),
      );
    },

    async refresh(handshake, refreshToken) {
      const tokens = await token(
        handshake.tokenEndpoint,
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: options.clientId,
          resource: handshake.resource,
        }),
      );
      // RFC 6749 §6: the server MAY issue a new refresh token; when it does not, the one sent is
      // still the one to keep — answered here so an app storing the answer cannot lose it.
      return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
    },
  };
}

/** A remote's metadata is input: `URL.parse`, never `new URL`, whose TypeError escapes uncoded. */
function urlOf(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  if (url !== null) url.hash = '';
  return url;
}

/** Loopback, the only host OAuth 2.1 (and RFC 8252 §8.3) lets an endpoint use plain `http:` on. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `https:`, or `http:` to this machine — never `javascript:`, `data:`, `file:` or a cleartext hop. */
function secureEndpoint(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
}

/** RFC 9728 §3.1: the suffix goes between host and path, then the root as a fallback. */
function wellKnown(url: URL, suffix: string): readonly string[] {
  const path = url.pathname === '/' ? '' : trimTrailingSlashes(url.pathname);
  const root = `${url.origin}/.well-known/${suffix}`;
  return path === '' ? [root] : [`${root}${path}`, root];
}

/** RFC 8414 first, then OIDC discovery in both placements the MCP spec lists. */
function authServerCandidates(issuer: URL): readonly string[] {
  const path = issuer.pathname === '/' ? '' : trimTrailingSlashes(issuer.pathname);
  return [
    `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
    `${issuer.origin}/.well-known/openid-configuration${path}`,
    ...(path === '' ? [] : [`${issuer.origin}${path}/.well-known/openid-configuration`]),
  ];
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    // Not JSON is "no document": the caller names the refusal.
    return undefined;
  }
}
