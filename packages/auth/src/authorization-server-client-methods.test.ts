// How a metadata-document client authenticates: it lists every method it has, this server takes the
// one it checks, which is none at all with PKCE, and refuses the client that offers only others, by
// the method's name. An assertion nobody verified is never read as proof, nor passed over.

import { describe, expect, test } from 'bun:test';
import type { AuthorizationServer } from './authorization-server';
import { authorizeUrl, pkce, post, REDIRECT, serverFixture } from './authorization-server-fixture';
import { CHATGPT_DOCUMENT, CLAUDE_DOCUMENT, CODEX_DOCUMENT } from './client-documents-fixture';

const DOC_ID = 'https://client.example/oauth/client.json';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/** A server that reads `body` as the document of every client. */
const serving = async (body: string): Promise<AuthorizationServer> =>
  (
    await serverFixture({
      fetch: async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      resolveHost: async () => ['93.184.216.34'],
    })
  ).server;

const read = (server: AuthorizationServer, clientId: string, redirect = REDIRECT) =>
  server.readRequest(authorizeUrl(clientId, pkce().challenge, { redirect_uri: redirect }));

/** The document of `DOC_ID` with these fields, read as an authorization request reads it. */
const reading = async (fields: Record<string, unknown>) =>
  read(
    await serving(
      JSON.stringify({
        client_id: DOC_ID,
        client_name: 'Doc',
        redirect_uris: [REDIRECT],
        ...fields,
      }),
    ),
    DOC_ID,
  );

const offering = (supported: unknown, preferred?: unknown) =>
  reading({
    token_endpoint_auth_methods_supported: supported,
    ...(preferred === undefined ? {} : { token_endpoint_auth_method: preferred }),
  });

/** Consent given to ChatGPT, and the form its token request sends as a public client. */
const consented = async () => {
  const server = await serving(CHATGPT_DOCUMENT);
  const { verifier, challenge } = pkce();
  const asked = await server.readRequest(
    authorizeUrl(CHATGPT, challenge, { redirect_uri: CHATGPT_REDIRECT }),
  );
  if (!asked.ok) return expect.unreachable(asked.description);
  const back = new URL(await server.approve({ subject: 'user-1', request: asked.request }));
  const form = {
    grant_type: 'authorization_code',
    code: back.searchParams.get('code') ?? '',
    code_verifier: verifier,
    redirect_uri: CHATGPT_REDIRECT,
    client_id: CHATGPT,
  };
  return { server, form };
};

describe('a real client’s document', () => {
  test('ChatGPT, which prefers private_key_jwt and also has none, is a public client', async () => {
    const asked = await read(await serving(CHATGPT_DOCUMENT), CHATGPT, CHATGPT_REDIRECT);
    expect(asked.ok && asked.request.client).toMatchObject({
      name: 'ChatGPT',
      host: 'chatgpt.com',
      authMethod: 'none',
      secretHash: null,
      grantTypes: ['authorization_code', 'refresh_token'],
    });
  });

  test('ChatGPT redeems its code by the verifier alone, and not without it', async () => {
    const { server, form } = await consented();
    const { code_verifier: _verifier, ...bare } = form;
    expect((await post(server, '/oauth/token', bare)).body['access_token']).toBeUndefined();
    const other = { ...form, code_verifier: pkce().verifier };
    expect((await post(server, '/oauth/token', other)).body['error']).toBe('invalid_grant');
    const tokens = await post(server, '/oauth/token', form);
    expect(tokens.status).toBe(200);
    expect(tokens.body['refresh_token']).toBeString();
  });

  test('Codex and Claude, which say none, read as before', async () => {
    for (const [body, redirect] of [
      [CODEX_DOCUMENT, 'http://127.0.0.1:4711/callback'],
      [CLAUDE_DOCUMENT, 'https://claude.ai/api/mcp/auth_callback'],
    ] as const) {
      const { client_id: id } = JSON.parse(body) as { client_id: string };
      expect((await read(await serving(body), id, redirect)).ok).toBe(true);
    }
  });
});

describe('the methods a document offers', () => {
  test('none among them, or none said at all, is a public client', async () => {
    for (const asked of [
      await reading({}),
      await reading({ token_endpoint_auth_method: 'none' }),
      await offering(['none']),
      await offering(['private_key_jwt', 'none']),
      await offering(['tls_client_auth', 'none'], 'tls_client_auth'),
    ]) {
      expect(asked.ok && asked.request.client.authMethod).toBe('none');
    }
  });

  test('only methods this server does not check: refused, and the method is named', async () => {
    for (const asked of [
      await offering(['private_key_jwt']),
      await offering(['private_key_jwt'], 'private_key_jwt'),
      await reading({ token_endpoint_auth_method: 'private_key_jwt' }),
    ]) {
      expect(asked).toMatchObject({ ok: false, error: 'invalid_client', redirectTo: null });
      expect(!asked.ok && asked.description).toContain('private_key_jwt');
    }
    const both = await offering(['tls_client_auth', 'private_key_jwt']);
    expect(!both.ok && both.description).toContain('tls_client_auth, private_key_jwt');
  });

  test('a method that needs a shared secret is refused first: its secret would be public', async () => {
    for (const method of ['client_secret_basic', 'client_secret_post', 'client_secret_jwt']) {
      for (const asked of [
        await reading({ token_endpoint_auth_method: method }),
        await offering([method, 'none'], method),
      ]) {
        expect(asked).toMatchObject({ ok: false, error: 'invalid_client', redirectTo: null });
        expect(!asked.ok && asked.description).toContain(method);
      }
    }
  });

  test('a list that is none, is empty, or leaves out the method it prefers is no client', async () => {
    for (const asked of [
      await offering('none'),
      await offering(['none', 7]),
      await offering([]),
      await offering(['none'], 'private_key_jwt'),
      await offering(['private_key_jwt'], 'none'),
      await reading({ token_endpoint_auth_method: 7 }),
    ]) {
      expect(asked).toMatchObject({ ok: false, error: 'invalid_client', redirectTo: null });
    }
  });

  test('a document’s own words never reach the page: what is no method name is not repeated', async () => {
    const asked = await offering(['Your account is locked, call +1 555 0100', '<b>x</b>']);
    expect(asked).toMatchObject({ ok: false, error: 'invalid_client' });
    expect(!asked.ok && asked.description).not.toMatch(/account|555|</);
    const many = await offering(Array.from({ length: 40 }, (_, n) => `method_${String(n)}`));
    expect(!many.ok && many.description.length).toBeLessThan(300);
  });
});

describe('the token endpoint', () => {
  test('refuses the client of such a document with invalid_client, naming the method', async () => {
    const server = await serving(
      JSON.stringify({
        client_id: DOC_ID,
        redirect_uris: [REDIRECT],
        token_endpoint_auth_methods_supported: ['private_key_jwt'],
      }),
    );
    const answer = await post(server, '/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: 'x',
      client_id: DOC_ID,
    });
    expect(answer).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    expect(answer.body['error_description']).toContain('private_key_jwt');
  });

  test('a client nobody knows is told nothing more than before', async () => {
    const { server } = await serverFixture();
    const form = { grant_type: 'refresh_token', refresh_token: 'x', client_id: 'c_nobody' };
    expect((await post(server, '/oauth/token', form)).body).toEqual({
      error: 'invalid_client',
      error_description: 'client authentication failed',
    });
  });

  test('an assertion is refused, never passed over, and spends no code', async () => {
    const { server, form } = await consented();
    for (const extra of [
      { client_assertion: 'e30.e30.x', client_assertion_type: BEARER },
      { client_assertion: 'e30.e30.x' },
      { client_assertion_type: BEARER },
    ]) {
      const answer = await post(server, '/oauth/token', { ...form, ...extra });
      expect(answer).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
      expect(answer.body['error_description']).toContain('client_assertion');
    }
    expect((await post(server, '/oauth/token', form)).status).toBe(200);
  });

  test('nor is an assertion passed over where a client revokes, or has a secret', async () => {
    const { server } = await serverFixture();
    const { client, clientSecret } = await server.registerClient({
      name: 'Service',
      authMethod: 'client_secret_post',
      grantTypes: ['client_credentials'],
      scopes: ['read'],
    });
    const form = { client_id: client.clientId, client_secret: clientSecret ?? '' };
    const assertion = { client_assertion: 'e30.e30.x', client_assertion_type: BEARER };
    const grant = { grant_type: 'client_credentials' };
    expect((await post(server, '/oauth/token', { ...form, ...grant })).status).toBe(200);
    for (const [path, rest] of [
      ['/oauth/token', grant],
      ['/oauth/revoke', { token: 'x' }],
      ['/oauth/introspect', { token: 'x' }],
    ] as const) {
      const answer = await post(server, path, { ...form, ...rest, ...assertion });
      expect(answer).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    }
  });

  test('a secret sent for a public client is refused, as before', async () => {
    const { server, form } = await consented();
    const answer = await post(server, '/oauth/token', { ...form, client_secret: 'guess' });
    expect(answer).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
  });
});
