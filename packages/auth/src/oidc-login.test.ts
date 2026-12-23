// `oidcLogin` end to end against the in-process issuer (`oidcDevIdp`): a real signed id token, a
// real PKCE-bound code. The happy path, and each refusal an app used to test in its own copy —
// state mismatch, a replayed nonce, an expired token, an unknown `kid` (one refresh, then refuse).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ConfigInvalidError, type FrozenClock, frozenClock, installLogSink } from '@ultimat3/core';
import { type Auth, defineAuth } from './auth';
import type { AuthRouteCaller } from './identity-provider-route-core';
import { installTotpReplay } from './limiter-install';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import type { OAuthProvider } from './oauth';
import type { OAuthFetch } from './oauth-exchange';
import { codeOf } from './oauth-login-fixture';
import { registeredOAuthProviders, restoreOAuthProviders } from './oauth-registry';
import { type OidcDevIdp, type OidcDevUser, oidcDevIdp } from './oidc-dev-idp';
import { OIDC_DISCOVERY_COOLDOWN_MS } from './oidc-discovery';
import { type OidcLogin, type OidcLoginOptions, oidcLogin } from './oidc-login';
import { verifySession } from './session';

const NOW = '2026-12-18T12:00:00.000Z';
const ORIGIN = 'https://app.test';
const SECRET = 's'.repeat(32);
const LOCAL = { ULTIMATE_ENV: 'test' };

const ada: OidcDevUser = {
  sub: 'ada-1',
  email: 'ada@corp.test',
  name: 'Ada Lovelace',
  claims: { groups: ['eng'] },
};

let before: readonly OAuthProvider[];
let clock: FrozenClock;
let adapter: MemoryAuthAdapter;
let auth: Auth;
let user: OidcDevUser;
let idp: OidcDevIdp;
let calls: { url: string; body: string; authorization?: string | null }[];
let down: boolean;
let logged: string[];
let releaseLogSink: () => void;

/** The issuer's transport, recorded — and switchable off, to play an outage. */
const transport: OAuthFetch = async (input, init) => {
  calls.push({
    url: input,
    body: String(init.body ?? ''),
    authorization: new Headers(init.headers).get('authorization'),
  });
  return down ? new Response('down', { status: 404 }) : await idp.fetch(input, init);
};
/** An issuer that takes the secret ONLY as Basic auth: anything else at its token endpoint is 401. */
const basicOnly: OAuthFetch = async (input, init) => {
  const basic =
    new Headers(init.headers).get('authorization') === `Basic ${btoa(`${idp.clientId}:shh-1`)}`;
  if (input.endsWith('/token') && (!basic || String(init.body ?? '').includes('client_secret'))) {
    return Response.json({ error: 'invalid_client' }, { status: 401 });
  }
  return await transport(input, init);
};
const fetched = (suffix: string): number => calls.filter((one) => one.url.endsWith(suffix)).length;
const refusedLine = (): string =>
  logged.findLast((line) => line.includes('auth.oauth.refused')) ?? '';

const signIn = (options: Partial<OidcLoginOptions> = {}): OidcLogin =>
  oidcLogin(auth, {
    id: 'corp',
    issuer: idp.issuer,
    clientId: idp.clientId,
    fetch: transport,
    baseUrl: ORIGIN,
    secret: SECRET,
    clock: auth.clock,
    successPath: '/app',
    toActor: (claims) => ({ roles: (claims['groups'] as string[]).map((group) => `g:${group}`) }),
    ...options,
  });

interface Attempt {
  readonly response: Response;
  readonly code: string | null;
  readonly callbackUrl: string;
  readonly cookie: string;
}

/** Start → the issuer's authorize leg → callback, as one browser. `tamper` edits the callback URL. */
async function attempt(
  login: OidcLogin,
  tamper?: (url: URL) => void,
  caller?: AuthRouteCaller,
): Promise<Attempt> {
  const started = await login.start.handle(new Request(`${ORIGIN}${login.start.path}`), caller);
  expect(started.status).toBe(302);
  const cookie = (started.headers.getSetCookie()[0] ?? '').split(';')[0] ?? '';
  const consented = await idp.authorize.handle(new Request(started.headers.get('location') ?? ''));
  const url = new URL(consented.headers.get('location') ?? '');
  tamper?.(url);
  const response = await login.callback.handle(new Request(url, { headers: { cookie } }), caller);
  return { response, code: await codeOf(response), callbackUrl: url.toString(), cookie };

  async function codeOf(answer: Response): Promise<string | null> {
    if (answer.status < 400) return null;
    return ((await answer.clone().json()) as { code: string }).code;
  }
}

beforeEach(() => {
  before = registeredOAuthProviders();
  adapter = memoryAuthAdapter();
  clock = frozenClock(NOW);
  auth = defineAuth({ adapter, clock });
  user = ada;
  idp = oidcDevIdp({ origin: ORIGIN, clock: auth.clock, user: () => user, env: LOCAL });
  calls = [];
  down = false;
  logged = [];
  releaseLogSink = installLogSink((line) => {
    logged.push(line);
  });
});

afterEach(() => {
  releaseLogSink();
  restoreOAuthProviders(before);
});

describe('unit · oidcLogin signs a person in through a discovered issuer', () => {
  test('happy path: a session, the user toActor described, one discovery for every sign-in', async () => {
    const login = signIn();
    expect(login.start.path).toBe('/auth/sso/corp');
    expect(login.callback.path).toBe('/auth/sso/corp/callback');
    // Mountable and unfetched: the boot scan imports this with no network.
    expect(calls).toEqual([]);

    const first = await attempt(login);
    expect(first.response.status).toBe(303);
    expect(first.response.headers.get('location')).toBe('/app');
    expect(first.response.headers.getSetCookie().join('\n')).toContain('x_session');
    const stored = await adapter.findUserByEmail('ada@corp.test');
    expect(stored?.roles).toEqual(['g:eng']);
    // No `emailDomains`: her account, and no proof of the address to anybody else.
    expect(stored?.emailVerifiedAt).toBeNull();

    expect((await attempt(login)).response.status).toBe(303);
    expect(fetched('/.well-known/openid-configuration')).toBe(1);
    expect(fetched('/jwks')).toBe(1);
  });

  test('the address the mount hands a leg is the stored session\u2019s, unless clientIp names one', async () => {
    const stored = async (login: OidcLogin): Promise<string | null | undefined> => {
      const { response } = await attempt(login, undefined, { ip: '203.0.113.7' });
      const cookie = response.headers.getSetCookie().find((one) => one.includes('x_session')) ?? '';
      const token = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1).split(';')[0] ?? '');
      return (await verifySession(auth.sessions, token)).ip;
    };
    expect(await stored(signIn())).toBe('203.0.113.7');
    // An app that reads its own proxy header still decides, and one that finds none falls back.
    expect(await stored(signIn({ clientIp: () => '198.51.100.9' }))).toBe('198.51.100.9');
    expect(await stored(signIn({ clientIp: () => null }))).toBe('203.0.113.7');
  });

  test('an issuer that states the domain stamps the address, on a first sign-in or a later one', async () => {
    await attempt(signIn());
    expect((await adapter.findUserByEmail('ada@corp.test'))?.emailVerifiedAt).toBeNull();
    const stated = signIn({ emailDomains: ['corp.test'] });
    expect((await attempt(stated)).response.status).toBe(303);
    expect((await adapter.findUserByEmail('ada@corp.test'))?.emailVerifiedAt).not.toBeNull();
    user = { ...ada, sub: 'grace-1', email: 'grace@corp.test' };
    await attempt(stated);
    expect((await adapter.findUserByEmail('grace@corp.test'))?.emailVerifiedAt).not.toBeNull();
  });

  test('a public client (no clientSecret) sends no secret; a confidential one sends its own', async () => {
    await attempt(signIn());
    expect(calls.find((one) => one.url.endsWith('/token'))?.body).not.toContain('client_secret');
    calls = [];
    await attempt(signIn({ clientSecret: 'shh-1' }));
    expect(calls.find((one) => one.url.endsWith('/token'))?.body).toContain('client_secret=shh-1');
  });

  // An issuer that accepts only `client_secret_basic` refuses a secret in the form body: the
  // method is the app's to state, and the exchange sends the secret where it says.
  test('tokenEndpointAuth: client_secret_basic sends the secret in the header, never the body', async () => {
    const done = await attempt(
      signIn({ clientSecret: 'shh-1', tokenEndpointAuth: 'client_secret_basic', fetch: basicOnly }),
    );
    expect(done.response.status).toBe(303);
    expect(done.response.headers.getSetCookie().join('\n')).toContain('x_session');
    const token = calls.find((one) => one.url.endsWith('/token'));
    expect(token?.body).not.toContain('client_secret');
  });

  test('an env-backed confidential client takes its tokenEndpointAuth too', async () => {
    const done = await attempt(
      signIn({
        clientId: undefined,
        tokenEndpointAuth: 'client_secret_basic',
        env: { ...LOCAL, CORP_CLIENT_ID: idp.clientId, CORP_CLIENT_SECRET: 'shh-1' },
        fetch: basicOnly,
      }),
    );
    expect(done.response.status).toBe(303);
    expect(done.response.headers.getSetCookie().join('\n')).toContain('x_session');
  });

  test('redirectPath moves the callback mount and the redirect_uri together', async () => {
    const login = signIn({ redirectPath: '/auth/oauth/:provider/callback' });
    expect(login.callback.path).toBe('/auth/oauth/corp/callback');
    const done = await attempt(login);
    expect(new URL(done.callbackUrl).pathname).toBe('/auth/oauth/corp/callback');
    expect(done.response.status).toBe(303);
    expect(await codeOf(Promise.resolve().then(() => signIn({ redirectPath: 'callback' })))).toBe(
      'X_CONFIG_INVALID',
    );
  });

  test('a lazy auth — async too — is asked once, by the first request', async () => {
    let asked = 0;
    const login = oidcLogin(
      async () => {
        asked += 1;
        await Promise.resolve();
        return auth;
      },
      {
        id: 'corp',
        issuer: idp.issuer,
        clientId: idp.clientId,
        fetch: transport,
        baseUrl: ORIGIN,
        secret: SECRET,
        clock: auth.clock,
      },
    );
    expect(asked).toBe(0);
    const starts = await Promise.all(
      [1, 2, 3].map(() => login.start.handle(new Request(`${ORIGIN}${login.start.path}`))),
    );
    expect(starts.map((one) => one.status)).toEqual([302, 302, 302]);
    expect((await attempt(login)).response.status).toBe(303);
    expect(asked).toBe(1);
    await attempt(login);
    expect(asked).toBe(1);
  });
});

describe('unit · oidcLogin refuses what it cannot bind to this browser', () => {
  test('state mismatch: X_OAUTH_STATE_INVALID, no token exchange, no session', async () => {
    const refused = await attempt(signIn(), (url) => url.searchParams.set('state', 'forged'));
    expect([refused.response.status, refused.code]).toEqual([400, 'X_OAUTH_STATE_INVALID']);
    expect(fetched('/token')).toBe(0);
    expect(await adapter.findUserByEmail('ada@corp.test')).toBeNull();
  });

  test('a callback URL replayed: the second use of one handshake is refused', async () => {
    const login = signIn();
    const done = await attempt(login);
    const replayed = await login.callback.handle(
      new Request(done.callbackUrl, { headers: { cookie: done.cookie } }),
    );
    expect(replayed.status).toBe(400);
    expect(((await replayed.json()) as { code: string }).code).toBe('X_OAUTH_STATE_INVALID');
    expect(fetched('/token')).toBe(1);
  });

  test('a TOTP replay guard installed after the first sign-in is the one the next callback asks', async () => {
    // The boot installs the shared ports after `runtime.ts` loads, and a test re-installs them: an
    // `Auth` copied by value on the first request kept this process's memory guard for life, so a
    // callback URL spent on one replica was good on every other.
    const login = signIn();
    expect((await attempt(login)).response.status).toBe(303);
    const claimed: string[] = [];
    const release = installTotpReplay(() => ({
      claim: async (subject) => {
        claimed.push(subject);
        return true;
      },
    }));
    try {
      expect((await attempt(login)).response.status).toBe(303);
    } finally {
      release();
    }
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toStartWith('oidc:corp:');
  });

  test('nonce replay: an id token minted for another handshake is X_OAUTH_STATE_INVALID', async () => {
    user = { ...ada, claims: { nonce: 'another-browsers-nonce' } };
    const refused = await attempt(signIn());
    expect([refused.response.status, refused.code]).toEqual([400, 'X_OAUTH_STATE_INVALID']);
    expect(refusedLine()).toContain('nonce');
    expect(await adapter.findUserByEmail('ada@corp.test')).toBeNull();
  });

  test('expired id_token: X_OAUTH_TOKEN_INVALID, no session', async () => {
    idp = oidcDevIdp({
      origin: ORIGIN,
      clock: frozenClock('2026-12-18T10:00:00.000Z'),
      env: LOCAL,
    });
    const refused = await attempt(signIn());
    expect([refused.response.status, refused.code]).toEqual([400, 'X_OAUTH_TOKEN_INVALID']);
    expect(refusedLine()).toContain('expired');
    expect(await adapter.findUserByEmail('dev@example.test')).toBeNull();
  });

  test('unknown kid: the key set is refreshed ONCE, then the token is refused', async () => {
    const login = signIn();
    expect((await attempt(login)).response.status).toBe(303);
    expect(fetched('/jwks')).toBe(1);

    await idp.rotateKey({ publish: false });
    const refused = await attempt(login);
    expect([refused.response.status, refused.code]).toEqual([400, 'X_OAUTH_TOKEN_INVALID']);
    expect(fetched('/jwks')).toBe(2);
    // A forged kid per attempt must not become an outbound request per attempt.
    expect((await attempt(login)).code).toBe('X_OAUTH_TOKEN_INVALID');
    expect(fetched('/jwks')).toBe(2);
  });

  test('a rotated key the issuer publishes heals with that one refresh', async () => {
    const login = signIn();
    await attempt(login);
    await idp.rotateKey();
    expect((await attempt(login)).response.status).toBe(303);
    expect(fetched('/jwks')).toBe(2);
  });

  test('toActor refusing a person mints no session', async () => {
    const login = signIn({
      toActor: () => {
        throw new ConfigInvalidError({ cause: 'not on the list', fix: 'edit the allow-list' });
      },
    });
    const refused = await attempt(login);
    expect(refused.code).toBe('X_CONFIG_INVALID');
    expect(refused.response.headers.getSetCookie().join('\n')).not.toContain('x_session=');
    expect(await adapter.findUserByEmail('ada@corp.test')).toBeNull();
  });
});

describe('unit · oidcLogin before the issuer answered', () => {
  test('an issuer that is down answers a coded refusal, and recovers once the cooldown passed', async () => {
    const login = signIn();
    down = true;
    const refused = await login.start.handle(new Request(`${ORIGIN}${login.start.path}`));
    expect(refused.status).toBe(502);
    const body = (await refused.json()) as { code: string; cause: string };
    expect(body.code).toBe('X_OAUTH_EXCHANGE_FAILED');
    // The operator's cause is in the log, never in an anonymous caller's body.
    expect(body.cause).not.toContain(idp.issuer);
    expect(refusedLine()).toContain('discovery');
    down = false;
    expect((await login.start.handle(new Request(`${ORIGIN}${login.start.path}`))).status).toBe(
      502,
    );
    expect(fetched('/.well-known/openid-configuration')).toBe(1);
    clock.advance(OIDC_DISCOVERY_COOLDOWN_MS);
    expect((await attempt(login)).response.status).toBe(303);
  });

  test('a blank clientId is refused by the boot guard and each leg, before anything is fetched', async () => {
    for (const clientId of ['', '  ']) {
      const login = signIn({ clientId });
      expect(await codeOf(Promise.resolve().then(() => login.assertConfigured()))).toBe(
        'X_CONFIG_INVALID',
      );
      for (const leg of [login.start, login.callback]) {
        const refused = await leg.handle(new Request(`${ORIGIN}${leg.path}`));
        expect(refused.status).toBe(500);
        expect(((await refused.json()) as { code: string }).code).toBe('X_CONFIG_INVALID');
      }
    }
    expect(refusedLine()).toContain('CORP_CLIENT_ID');
    expect(calls).toEqual([]);
    // Left out, the environment is asked per request: the boot guard has nothing to judge.
    signIn({ clientId: undefined, env: {} }).assertConfigured();
  });

  test('an unset issuer: assertConfigured throws X_CONFIG_INVALID, each leg answers it, nothing is fetched', async () => {
    const login = signIn({ issuer: '' });
    expect(await codeOf(Promise.resolve().then(() => login.assertConfigured()))).toBe(
      'X_CONFIG_INVALID',
    );
    const refused = await login.start.handle(new Request(`${ORIGIN}${login.start.path}`));
    expect(refused.status).toBe(500);
    expect(((await refused.json()) as { code: string }).code).toBe('X_CONFIG_INVALID');
    expect(calls).toEqual([]);
  });
});

describe('unit · oidcDevIdp exists in development and test only', () => {
  test('production, staging and an unnamed environment refuse it at construction', async () => {
    for (const env of [{ ULTIMATE_ENV: 'production' }, { ULTIMATE_ENV: 'staging' }, {}]) {
      const built = Promise.resolve().then(() => oidcDevIdp({ origin: ORIGIN, env }));
      expect(await codeOf(built)).toBe('X_CONFIG_INVALID');
    }
    expect(oidcDevIdp({ origin: ORIGIN, env: { ULTIMATE_ENV: 'development' } }).issuer).toBe(
      `${ORIGIN}/_dev/idp`,
    );
  });

  test('the authorize leg redirects to its own origin only, and a code is single-use', async () => {
    const elsewhere = `${idp.issuer}/authorize?client_id=${idp.clientId}&redirect_uri=https://evil.test/cb`;
    expect((await idp.authorize.handle(new Request(elsewhere))).status).toBe(400);
    const done = await attempt(signIn());
    const spent = calls.find((one) => one.url.endsWith('/token'));
    const again = await idp.fetch(spent?.url ?? '', { method: 'POST', body: spent?.body ?? '' });
    expect(done.response.status).toBe(303);
    expect(again.status).toBe(400);
  });
});
