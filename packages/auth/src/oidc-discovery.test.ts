// `oidcDiscovery`: one discovery document however many first requests arrive together, a failure
// answered from memory for a cooldown and then asked again, and a refusal before any fetch for an issuer that is
// unset or an id another issuer already holds.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, frozenClock, runWithContext } from '@ultimat3/core';
import type { OAuthProvider } from './oauth';
import type { OAuthFetch } from './oauth-exchange';
import { codeOf } from './oauth-login-fixture';
import {
  hasOAuthProvider,
  registeredOAuthProviders,
  restoreOAuthProviders,
} from './oauth-registry';
import { OIDC_DISCOVERY_COOLDOWN_MS, oidcDiscovery } from './oidc-discovery';

const ISSUER = 'https://sso.corp.test';
const clock = frozenClock('2026-12-18T12:00:00.000Z');

const document = (issuer: string = ISSUER): Record<string, string> => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  userinfo_endpoint: `${issuer}/userinfo`,
  jwks_uri: `${issuer}/jwks`,
});

/** An issuer that answers after a turn of the loop, so concurrent callers really overlap. */
const issuerFetch = (answer: () => Response): { fetch: OAuthFetch; calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (input) => {
      calls.push(input);
      await new Promise((resolve) => setImmediate(resolve));
      return answer();
    },
  };
};

let before: readonly OAuthProvider[];

beforeEach(() => {
  before = registeredOAuthProviders();
});

afterEach(() => {
  restoreOAuthProviders(before);
});

describe('unit · oidcDiscovery is single-flight', () => {
  test('50 concurrent first calls make one discovery fetch and register once', async () => {
    const issuer = issuerFetch(() => Response.json(document()));
    const discovery = oidcDiscovery({ id: 'corp', issuer: ISSUER, fetch: issuer.fetch, clock });
    expect(issuer.calls).toEqual([]);

    const all = await Promise.all(Array.from({ length: 50 }, () => discovery.ready()));

    expect(issuer.calls).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
    expect(new Set(all.map((one) => one.provider)).size).toBe(1);
    expect(new Set(all.map((one) => one.keys)).size).toBe(1);
    expect(all[0]?.provider.issuers).toEqual([ISSUER]);
    expect(hasOAuthProvider('corp')).toBe(true);

    await discovery.ready();
    expect(issuer.calls).toHaveLength(1);
  });

  test('a failed discovery is asked again once its cooldown passed, and not before', async () => {
    const clock = frozenClock('2026-12-18T12:00:00.000Z');
    let healthy = false;
    const issuer = issuerFetch(() =>
      healthy ? Response.json(document()) : new Response('down', { status: 404 }),
    );
    const discovery = oidcDiscovery({ id: 'corp', issuer: ISSUER, fetch: issuer.fetch, clock });

    const failed = await Promise.all(Array.from({ length: 5 }, () => codeOf(discovery.ready())));
    expect(failed).toEqual(Array.from({ length: 5 }, () => 'X_OAUTH_EXCHANGE_FAILED'));
    expect(issuer.calls).toHaveLength(1);
    expect(hasOAuthProvider('corp')).toBe(false);

    // Two hundred visitors of a sign-in page whose issuer is down are not two hundred requests to it.
    clock.advance(OIDC_DISCOVERY_COOLDOWN_MS - 1);
    for (let visit = 0; visit < 200; visit += 1) {
      expect(await codeOf(discovery.ready())).toBe('X_OAUTH_EXCHANGE_FAILED');
    }
    expect(issuer.calls).toHaveLength(1);

    clock.advance(1);
    healthy = true;
    expect((await discovery.ready()).provider.id).toBe('corp');
    expect(issuer.calls).toHaveLength(2);
  });

  test('a caller that hangs up neither fails the others nor starts the cooldown', async () => {
    const hangup = new AbortController();
    const calls: string[] = [];
    const discovery = oidcDiscovery({
      id: 'corp',
      issuer: ISSUER,
      clock,
      fetch: async (input, init) => {
        calls.push(input);
        hangup.abort();
        await new Promise((resolve) => setImmediate(resolve));
        init.signal?.throwIfAborted();
        return Response.json(document());
      },
    });
    const first = runWithContext(ctxOf({ signal: hangup.signal }), () => discovery.ready());
    const joined = discovery.ready();
    expect((await first).provider.id).toBe('corp');
    expect((await joined).provider.id).toBe('corp');
    expect(calls).toHaveLength(1);
  });
});

describe('unit · oidcDiscovery refuses before it fetches', () => {
  test('an unset issuer is X_CONFIG_INVALID, at assertConfigured and on the first call', async () => {
    const issuer = issuerFetch(() => Response.json(document()));
    const discovery = oidcDiscovery({ id: 'corp', issuer: '  ', fetch: issuer.fetch, clock });
    expect(await codeOf(Promise.resolve().then(() => discovery.assertConfigured()))).toBe(
      'X_CONFIG_INVALID',
    );
    expect(await codeOf(discovery.ready())).toBe('X_CONFIG_INVALID');
    expect(issuer.calls).toEqual([]);
  });

  test('an id already discovered for the same issuer is reused with no second fetch', async () => {
    const issuer = issuerFetch(() => Response.json(document()));
    const options = { id: 'corp', issuer: ISSUER, fetch: issuer.fetch, clock };
    const first = await oidcDiscovery(options).ready();
    const second = await oidcDiscovery({ ...options, issuer: `${ISSUER}/` }).ready();
    expect(second.provider).toBe(first.provider);
    expect(issuer.calls).toHaveLength(1);
  });

  test('an id another issuer holds is X_OAUTH_PROVIDER_DUPLICATE, never a silent reuse', async () => {
    const issuer = issuerFetch(() => Response.json(document()));
    await oidcDiscovery({ id: 'corp', issuer: ISSUER, fetch: issuer.fetch, clock }).ready();
    const other = oidcDiscovery({
      id: 'corp',
      issuer: 'https://evil.test',
      fetch: issuer.fetch,
      clock,
    });
    expect(await codeOf(other.ready())).toBe('X_OAUTH_PROVIDER_DUPLICATE');
    expect(issuer.calls).toHaveLength(1);
  });
});

describe('unit · oidcDiscovery answers each caller its own options', () => {
  // The registry keeps the first registration; a second call for the same issuer and id must not
  // be handed the first one's scopes or token endpoint method.
  test('a second discovery of one issuer gets its own scopes and tokenEndpointAuth', async () => {
    const issuer = issuerFetch(() => Response.json(document()));
    const first = await oidcDiscovery({
      id: 'corp',
      issuer: ISSUER,
      fetch: issuer.fetch,
      clock,
    }).ready();
    const second = await oidcDiscovery({
      id: 'corp',
      issuer: ISSUER,
      scopes: ['openid', 'groups'],
      tokenEndpointAuth: 'client_secret_basic',
      fetch: issuer.fetch,
      clock,
    }).ready();
    expect(second.provider.scopes).toEqual(['openid', 'groups']);
    expect(second.provider.tokenEndpointAuth).toBe('client_secret_basic');
    expect(first.provider.scopes).not.toEqual(['openid', 'groups']);
    expect(second.provider.issuers).toEqual(first.provider.issuers);
  });

  test("a later discovery that omits tokenEndpointAuth gets the default, not the first one's none", async () => {
    const issuer = issuerFetch(() => Response.json(document()));
    await oidcDiscovery({
      id: 'corp',
      issuer: ISSUER,
      tokenEndpointAuth: 'none',
      fetch: issuer.fetch,
      clock,
    }).ready();
    const second = await oidcDiscovery({
      id: 'corp',
      issuer: ISSUER,
      fetch: issuer.fetch,
      clock,
    }).ready();
    // Absent is `client_secret_post`: the field left off, never the registered `none` carried over.
    expect(second.provider.tokenEndpointAuth).toBeUndefined();
  });

  test("an empty issuer's fix quotes the URL placeholder, so it pastes into a shell", async () => {
    const discovery = oidcDiscovery({ id: 'corp', issuer: ' ', clock });
    expect(() => discovery.assertConfigured()).toThrow(
      expect.objectContaining({ fix: expect.stringContaining("='https://<the issuer URL>'") }),
    );
  });
});
