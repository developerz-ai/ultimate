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

  test('a native client on an ephemeral loopback port signs in (RFC 8252 §7.3)', async () => {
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
    const bound = 'http://127.0.0.1:49152/callback';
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
    expect(await redeem('http://127.0.0.1/callback')).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
    expect(await redeem('http://127.0.0.1:49153/callback')).toMatchObject({ status: 400 });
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
      'http://localhost:49152/callback',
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
