// Screening an authorization request: what a consent page may show, and which refusals it shows
// in place instead of redirecting (an unknown client, an unregistered redirect). Every redirect
// variant a lenient matcher would accept is refused; `plain` PKCE is refused; scopes narrow.

import { describe, expect, test } from 'bun:test';
import {
  authorizeUrl,
  ISSUER,
  pkce,
  post,
  REDIRECT,
  RESOURCE,
  serverFixture,
} from './authorization-server-fixture';
import { isRegisteredRedirect } from './authorization-server-request';

describe('readRequest', () => {
  test('a well-formed request reads as the client, scopes, resource and redirect', async () => {
    const { server, client } = await serverFixture();
    const read = await server.readRequest(authorizeUrl(client.clientId, pkce().challenge));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.request.client.clientId).toBe(client.clientId);
    expect(read.request.scopes).toEqual(['read', 'write']);
    expect(read.request.resource).toBe(RESOURCE);
    expect(read.request.redirectUri).toBe(REDIRECT);
  });

  test('every redirect variant is refused and shown, never redirected to', async () => {
    const { server, client } = await serverFixture();
    const variants = [
      `${REDIRECT}/`,
      `${REDIRECT}?x=1`,
      REDIRECT.toUpperCase(),
      REDIRECT.replace('https://', 'http://'),
      `${REDIRECT}/../callback`,
      REDIRECT.replace('app.test', 'app.test.evil.test'),
      REDIRECT.slice(0, -1),
      `${REDIRECT}#frag`,
    ];
    for (const redirect_uri of variants) {
      const read = await server.readRequest(
        authorizeUrl(client.clientId, pkce().challenge, { redirect_uri }),
      );
      expect(read).toMatchObject({ ok: false, error: 'invalid_request', redirectTo: null });
    }
  });

  test('an unknown client is shown, never redirected to', async () => {
    const { server } = await serverFixture();
    const read = await server.readRequest(authorizeUrl('c_nobody', pkce().challenge));
    expect(read).toMatchObject({ ok: false, error: 'invalid_client', redirectTo: null });
  });

  test('plain PKCE, a missing method and a missing challenge are refused with iss', async () => {
    const { server, client } = await serverFixture();
    const { challenge } = pkce();
    for (const extra of [
      { code_challenge_method: 'plain' },
      { code_challenge_method: '' },
      { code_challenge: '' },
    ]) {
      const read = await server.readRequest(authorizeUrl(client.clientId, challenge, extra));
      expect(read.ok).toBe(false);
      if (read.ok) continue;
      expect(read.error).toBe('invalid_request');
      const back = new URL(read.redirectTo ?? '');
      expect(back.searchParams.get('iss')).toBe(ISSUER);
      expect(back.searchParams.get('state')).toBe('st-1');
    }
  });

  test('scopes narrow: asking for fewer is fine, beyond the client is invalid_scope', async () => {
    const { server, client } = await serverFixture();
    const fewer = await server.readRequest(
      authorizeUrl(client.clientId, pkce().challenge, { scope: 'read' }),
    );
    expect(fewer.ok && fewer.request.scopes).toEqual(['read']);
    const beyond = await server.readRequest(
      authorizeUrl(client.clientId, pkce().challenge, { scope: 'read admin' }),
    );
    expect(beyond).toMatchObject({ ok: false, error: 'invalid_scope' });
  });

  test('a resource this server does not serve is invalid_target', async () => {
    const { server, client } = await serverFixture();
    const read = await server.readRequest(
      authorizeUrl(client.clientId, pkce().challenge, { resource: 'https://other.test/mcp' }),
    );
    expect(read).toMatchObject({ ok: false, error: 'invalid_target' });
  });

  test('a repeated parameter is refused', async () => {
    const { server, client } = await serverFixture();
    const url = new URL(authorizeUrl(client.clientId, pkce().challenge));
    url.searchParams.append('redirect_uri', REDIRECT);
    const read = await server.readRequest(url);
    expect(read).toMatchObject({ ok: false, error: 'invalid_request', redirectTo: null });
  });

  test('approve re-screens: a forged request is X_AUTH_CONSENT_INVALID', async () => {
    const { server, client } = await serverFixture();
    const read = await server.readRequest(authorizeUrl(client.clientId, pkce().challenge));
    if (!read.ok) return expect.unreachable('the fixture request must read');
    const forged = { ...read.request, redirectUri: 'https://evil.test/cb' };
    await expect(server.approve({ subject: 'u', request: forged })).rejects.toMatchObject({
      code: 'X_AUTH_CONSENT_INVALID',
    });
    await expect(
      server.approve({ subject: 'u', request: read.request, scopes: ['admin'] }),
    ).rejects.toMatchObject({ code: 'X_AUTH_CONSENT_INVALID' });
  });

  test.each([
    ['http://127.0.0.1/callback', 'http://127.0.0.1:49152/callback'],
    ['http://localhost/callback', 'http://localhost:49152/callback'],
  ])('a native client on an ephemeral loopback port signs in: %s', async (registered, bound) => {
    const docId = 'https://client.example/oauth/client.json';
    const { server } = await serverFixture({
      fetch: async () =>
        Response.json({
          client_id: docId,
          redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
        }),
      resolveHost: async () => ['93.184.216.34'],
    });
    const { verifier, challenge } = pkce();
    const read = await server.readRequest(
      authorizeUrl(docId, challenge, { redirect_uri: bound, scope: 'read' }),
    );
    if (!read.ok) return expect.unreachable(`refused: ${read.description}`);
    expect(read.request.redirectUri).toBe(bound);
    const back = new URL(await server.approve({ subject: 'user-1', request: read.request }));
    expect(`${back.origin}${back.pathname}`).toBe(bound);
    const redeem = (redirect_uri: string) =>
      post(server, '/oauth/token', {
        grant_type: 'authorization_code',
        code: back.searchParams.get('code') ?? '',
        code_verifier: verifier,
        redirect_uri,
        client_id: docId,
      });
    // The exchange names the URI the code was issued for, port and all (RFC 6749 §4.1.3).
    expect(await redeem(registered)).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
    expect(await redeem(bound.replace('49152', '49153'))).toMatchObject({ status: 400 });
    expect((await redeem(bound)).status).toBe(200);
  });

  test('a loopback redirect differing by more than the port is shown, never redirected to', async () => {
    const { server } = await serverFixture();
    const { client } = await server.registerClient({
      name: 'Native',
      redirectUris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
      grantTypes: ['authorization_code'],
      scopes: ['read'],
    });
    for (const redirect_uri of [
      'http://127.0.0.1:49152/other',
      'http://127.0.0.1:49152/callback?x=1',
      'http://[::1]:49152/callback',
      'https://127.0.0.1:49152/callback',
      'https://localhost:49152/callback',
      'http://localhost:49152/other',
      'http://localhost.evil.test:49152/callback',
      'http://127.0.0.1:49152@evil.test/callback',
      'http://127.0.0.1:99999/callback',
    ]) {
      const read = await server.readRequest(
        authorizeUrl(client.clientId, pkce().challenge, { redirect_uri }),
      );
      expect(read, redirect_uri).toMatchObject({
        ok: false,
        error: 'invalid_request',
        redirectTo: null,
      });
    }
  });
});

const V4 = 'http://127.0.0.1/callback';
const V6 = 'http://[::1]/callback';

describe('isRegisteredRedirect', () => {
  test('a loopback IP redirect matches its registration on any port', () => {
    expect(isRegisteredRedirect([V4], 'http://127.0.0.1:49152/callback')).toBe(true);
    // Every registration is tried, not the first alone.
    expect(isRegisteredRedirect([V4, V6], 'http://[::1]:49152/callback')).toBe(true);
    // A zero-padded port is the same port.
    expect(isRegisteredRedirect([V4], 'http://127.0.0.1:049152/callback')).toBe(true);
    expect(isRegisteredRedirect([V4], 'http://127.0.0.1:65535/callback')).toBe(true);
    // A registered port is no more binding than an absent one.
    expect(isRegisteredRedirect(['http://127.0.0.1:8080/callback'], V4)).toBe(true);
    expect(
      isRegisteredRedirect(['http://127.0.0.1:8080/callback'], 'http://127.0.0.1:1/callback'),
    ).toBe(true);
    expect(isRegisteredRedirect(['http://127.0.0.1?a=1'], 'http://127.0.0.1:5000?a=1')).toBe(true);
    expect(isRegisteredRedirect(['http://127.0.0.1'], 'http://127.0.0.1:5000')).toBe(true);
  });

  test('only the port is free: path, query, host and scheme still match exactly', () => {
    const refused = [
      'http://127.0.0.1:49152/other',
      'http://127.0.0.1:49152/callback/',
      'http://127.0.0.1:49152/Callback',
      'http://127.0.0.1:49152/callback?x=1',
      'http://127.0.0.1:49152/callback#frag',
      'http://127.0.0.1:49152/a/../callback',
      'http://127.0.0.1:49152/callback?',
      'http://127.0.0.1:49152',
      'http://[::1]:49152/callback',
      'http://127.0.0.2:49152/callback',
      'http://localhost:49152/callback',
      'https://127.0.0.1:49152/callback',
      'HTTP://127.0.0.1:49152/callback',
      'http://127.0.0.1.evil.test:49152/callback',
      'http://127.0.0.1:49152@evil.test/callback',
      'http://user@127.0.0.1:49152/callback',
      'http://127.0.0.1:65536/callback',
      'http://127.0.0.1:123456/callback',
      'http://127.0.0.1:/callback',
      'http://127.0.0.1:4a/callback',
      'http://127.0.0.1:-1/callback',
    ];
    for (const requested of refused) {
      expect(isRegisteredRedirect([V4], requested), requested).toBe(false);
    }
  });

  test('nothing is normalised: dot segments and query order are bytes', () => {
    const registered = ['http://127.0.0.1/callback?a=1&b=2'];
    expect(isRegisteredRedirect(registered, 'http://127.0.0.1:49152/callback?a=1&b=2')).toBe(true);
    expect(isRegisteredRedirect(registered, 'http://127.0.0.1:49152/callback?b=2&a=1')).toBe(false);
    expect(isRegisteredRedirect(registered, 'http://127.0.0.1:49152/a/../callback?a=1&b=2')).toBe(
      false,
    );
  });

  test('an http localhost redirect matches its registration on any port', () => {
    const registered = ['http://localhost/callback'];
    expect(isRegisteredRedirect(registered, 'http://localhost/callback')).toBe(true);
    expect(isRegisteredRedirect(registered, 'http://localhost:49152/callback')).toBe(true);
    expect(
      isRegisteredRedirect(['http://localhost:8080/callback'], 'http://localhost:1/callback'),
    ).toBe(true);
    expect(isRegisteredRedirect(['http://localhost?a=1'], 'http://localhost:5000?a=1')).toBe(true);
  });

  test('localhost and a loopback IP never stand in for each other', () => {
    expect(
      isRegisteredRedirect(['http://localhost/callback'], 'http://127.0.0.1:49152/callback'),
    ).toBe(false);
    expect(isRegisteredRedirect(['http://localhost/callback'], 'http://[::1]:49152/callback')).toBe(
      false,
    );
    expect(isRegisteredRedirect([V4, V6], 'http://localhost:49152/callback')).toBe(false);
    expect(isRegisteredRedirect([V4], 'http://localhost/callback')).toBe(false);
  });

  test('a localhost redirect frees the port only: the rest is bytes', () => {
    const registered = ['http://localhost/callback'];
    for (const requested of [
      'http://localhost:49152/other',
      'http://localhost:49152/callback/',
      'http://localhost:49152/callback?x=1',
      'http://localhost:49152/callback#frag',
      'http://LOCALHOST:49152/callback',
      'http://localhost.:49152/callback',
      'http://localhost.evil.test:49152/callback',
      'http://localhost:49152@evil.test/callback',
      'http://user@localhost:49152/callback',
      'http://localhost:65536/callback',
      'http://localhost:/callback',
      'https://localhost:49152/callback',
    ]) {
      expect(isRegisteredRedirect(registered, requested), requested).toBe(false);
    }
    const query = ['http://localhost/callback?a=1&b=2'];
    expect(isRegisteredRedirect(query, 'http://localhost:49152/callback?a=1&b=2')).toBe(true);
    expect(isRegisteredRedirect(query, 'http://localhost:49152/callback?b=2&a=1')).toBe(false);
  });

  test('an https localhost redirect keeps the exact match', () => {
    const registered = ['https://localhost/callback'];
    expect(isRegisteredRedirect(registered, 'https://localhost/callback')).toBe(true);
    expect(isRegisteredRedirect(registered, 'https://localhost:8443/callback')).toBe(false);
    expect(
      isRegisteredRedirect(['https://localhost:8443/callback'], 'https://localhost/callback'),
    ).toBe(false);
  });

  test('https and a non-loopback host keep the byte for byte match, port included', () => {
    const registered = ['https://app.test/callback', 'https://127.0.0.1/callback'];
    expect(isRegisteredRedirect(registered, 'https://app.test/callback')).toBe(true);
    expect(isRegisteredRedirect(registered, 'https://app.test:8443/callback')).toBe(false);
    expect(isRegisteredRedirect(registered, 'https://127.0.0.1:8443/callback')).toBe(false);
    expect(
      isRegisteredRedirect(['http://app.test/callback'], 'http://app.test:8080/callback'),
    ).toBe(false);
    expect(isRegisteredRedirect(registered, 'https://app.test:443/callback')).toBe(false);
  });

  test('no registration, no match', () => {
    expect(isRegisteredRedirect([], 'http://127.0.0.1:49152/callback')).toBe(false);
  });
});
