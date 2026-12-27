// `mcpOAuthClient()` against a fake MCP server + authorization server: discovery follows RFC 9728
// then RFC 8414, the authorize URL carries PKCE S256, `resource` and the client ID metadata
// document's URL, the exchange sends the verifier and `resource`, and a wrong state or another
// issuer's answer never reaches the token endpoint. An issuer that offers no S256 is refused.

import { describe, expect, test } from 'bun:test';
import { mcpIssuerMatches, mcpOAuthClient } from './remote-oauth';

/** RFC 7636 S256, computed here independently of the code under test. */
const s256 = (verifier: string): string =>
  new Bun.CryptoHasher('sha256').update(verifier).digest('base64url');

const MCP = 'https://mcp.vendor.test/mcp';
const ISSUER = 'https://auth.vendor.test';
const CLIENT_ID = 'https://app.test/oauth/mcp-client.json';

interface Sent {
  readonly url: string;
  readonly body: string;
}

function vendor(
  asOverrides: Record<string, unknown> = {},
  prmOverrides: Record<string, unknown> = {},
) {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    sent.push({ url, body: init.body === undefined ? '' : String(init.body) });
    if (url === 'https://mcp.vendor.test/.well-known/oauth-protected-resource/mcp') {
      return Response.json({
        resource: MCP,
        authorization_servers: [ISSUER],
        scopes_supported: ['docs:read'],
        ...prmOverrides,
      });
    }
    if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
        ...asOverrides,
      });
    }
    if (url === `${ISSUER}/token`) {
      return Response.json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
    }
    return new Response('not here', { status: 404 });
  };
  const oauth = mcpOAuthClient({
    clientId: CLIENT_ID,
    clientName: 'Demo',
    redirectUri: 'https://app.test/oauth/mcp/callback',
    dial: 'named',
    fetch,
  });
  return { oauth, sent };
}

describe('mcpOAuthClient', () => {
  test('discovery, then an authorize URL bound by PKCE S256 and resource', async () => {
    const { oauth } = vendor();
    const { authorizeUrl, handshake } = await oauth.begin(MCP);
    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('resource')).toBe(MCP);
    expect(url.searchParams.get('scope')).toBe('docs:read');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(s256(handshake.verifier));
    expect(url.searchParams.get('state')).toBe(handshake.state);
    expect(handshake.tokenEndpoint).toBe(`${ISSUER}/token`);
  });

  test('the exchange sends the verifier and resource, and answers the tokens', async () => {
    const { oauth, sent } = vendor();
    const { handshake } = await oauth.begin(MCP);
    const tokens = await oauth.exchange(handshake, { code: 'c-1', state: handshake.state });
    expect(tokens).toEqual({ accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600 });
    const form = new URLSearchParams(sent.at(-1)?.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code_verifier')).toBe(handshake.verifier);
    expect(form.get('resource')).toBe(MCP);
    expect(form.get('client_id')).toBe(CLIENT_ID);
    const refreshed = await oauth.refresh(handshake, 'rt-1');
    expect(refreshed.accessToken).toBe('at-1');
    expect(new URLSearchParams(sent.at(-1)?.body).get('grant_type')).toBe('refresh_token');
  });

  test('a callback with another state never reaches the token endpoint', async () => {
    const { oauth, sent } = vendor();
    const { handshake } = await oauth.begin(MCP);
    const before = sent.length;
    await expect(oauth.exchange(handshake, { code: 'c', state: 'forged' })).rejects.toMatchObject({
      code: 'X_MCP_REMOTE_REFUSED',
    });
    expect(sent.length).toBe(before);
  });

  test('the handshake says where a token can be revoked, when the server names an https: URL', async () => {
    const at = async (revocation_endpoint?: unknown) =>
      (await vendor({ revocation_endpoint }).oauth.begin(MCP)).handshake;
    expect(await at(`${ISSUER}/revoke`)).toMatchObject({ revocationEndpoint: `${ISSUER}/revoke` });
    // It is optional (RFC 8414 §2): a server that names none, or no usable one, still signs people in.
    for (const none of [undefined, null, 7, '', 'revoke', `http://auth.vendor.test/revoke`]) {
      expect(await at(none)).not.toHaveProperty('revocationEndpoint');
    }
  });

  const PROMISED = { authorization_response_iss_parameter_supported: true };

  test('a code another authorization server gave out never reaches this one (RFC 9207)', async () => {
    // The metadata names another server's authorize page: its answer says who gave the code.
    const { oauth, sent } = vendor({ authorization_endpoint: 'https://honest.test/authorize' });
    const { handshake } = await oauth.begin(MCP);
    expect(handshake).toMatchObject({ issuer: ISSUER, issRequired: false });
    const callback = { code: 'c', state: handshake.state };
    const before = sent.length;
    // Compared as they are: a trailing slash is another issuer (RFC 9207 §2.4).
    for (const iss of ['https://honest.test', `${ISSUER}/`, '']) {
      await expect(oauth.exchange(handshake, callback, { iss })).rejects.toMatchObject({
        code: 'X_MCP_REMOTE_REFUSED',
      });
    }
    expect(sent.length).toBe(before);
    const tokens = await oauth.exchange(handshake, callback, { iss: ISSUER });
    expect(tokens.accessToken).toBe('at-1');
  });

  test('a missing `iss` is refused where the metadata promises one, and only there', async () => {
    const promised = vendor(PROMISED);
    const { handshake } = await promised.oauth.begin(MCP);
    expect(handshake.issRequired).toBe(true);
    const callback = { code: 'c', state: handshake.state };
    const before = promised.sent.length;
    await expect(promised.oauth.exchange(handshake, callback, { iss: null })).rejects.toMatchObject(
      { code: 'X_MCP_REMOTE_REFUSED' },
    );
    expect(promised.sent.length).toBe(before);
    // An app that does not hand it over yet works as before.
    expect((await promised.oauth.exchange(handshake, callback)).accessToken).toBe('at-1');

    const silent = vendor();
    const other = await silent.oauth.begin(MCP);
    const answer = { code: 'c', state: other.handshake.state };
    const tokens = await silent.oauth.exchange(other.handshake, answer, { iss: null });
    expect(tokens.accessToken).toBe('at-1');
  });

  test('who names nobody is refused, never taken for one who says nothing', async () => {
    const { oauth, sent } = vendor();
    const { handshake } = await oauth.begin(MCP);
    const before = sent.length;
    // @ts-expect-error `iss` is what the third argument is for: `null` says the callback had none.
    const unsaid = oauth.exchange(handshake, { code: 'c', state: handshake.state }, {});
    await expect(unsaid).rejects.toMatchObject({ code: 'X_MCP_REMOTE_REFUSED' });
    expect(sent.length).toBe(before);
  });

  test('a handshake kept from before it named its issuer takes no `iss` on trust', () => {
    expect(mcpIssuerMatches({}, null)).toBe(true);
    expect(mcpIssuerMatches({}, ISSUER)).toBe(false);
  });

  test('an issuer without S256, or without metadata documents, is refused', async () => {
    await expect(
      vendor({ code_challenge_methods_supported: ['plain'] }).oauth.begin(MCP),
    ).rejects.toMatchObject({ code: 'X_MCP_REMOTE_REFUSED' });
    await expect(
      vendor({ client_id_metadata_document_supported: false }).oauth.begin(MCP),
    ).rejects.toMatchObject({ code: 'X_MCP_REMOTE_REFUSED' });
  });

  test('the metadata document names the client, its redirect and no secret', () => {
    expect(vendor().oauth.metadata()).toMatchObject({
      client_id: CLIENT_ID,
      redirect_uris: ['https://app.test/oauth/mcp/callback'],
      token_endpoint_auth_method: 'none',
    });
  });

  /** Metadata a remote server controls is input: a value that is no URL is a coded refusal. */
  const refusedCode = { code: 'X_MCP_REMOTE_REFUSED' };

  test('an authorization server that is no URL is refused, never a bare TypeError', async () => {
    await expect(
      vendor({}, { authorization_servers: ['not a url'] }).oauth.begin(MCP),
    ).rejects.toMatchObject(refusedCode);
  });

  for (const field of ['authorization_endpoint', 'token_endpoint']) {
    test(`a ${field} that is no URL is refused`, async () => {
      await expect(vendor({ [field]: 'not a url' }).oauth.begin(MCP)).rejects.toMatchObject(
        refusedCode,
      );
    });
  }

  for (const [field, value] of [
    ['authorization_endpoint', 'javascript:alert(document.domain)//'],
    ['authorization_endpoint', 'data:text/html,<script>alert(1)</script>'],
    ['authorization_endpoint', 'http://auth.vendor.test/authorize'],
    ['token_endpoint', 'file:///etc/passwd'],
  ] as const) {
    test(`a ${field} that is not https: (${value.slice(0, 11)}) is refused`, async () => {
      // An authorizeUrl is rendered as a link: a `javascript:` one runs in the app's origin.
      await expect(vendor({ [field]: value }).oauth.begin(MCP)).rejects.toMatchObject(refusedCode);
    });
  }

  test('a loopback http: authorization server still works, as RFC 8252 allows', async () => {
    const start = await vendor({
      authorization_endpoint: 'http://127.0.0.1:9999/authorize',
    }).oauth.begin(MCP);
    expect(start.authorizeUrl).toStartWith('http://127.0.0.1:9999/authorize?');
  });

  test('a server URL that is no URL is refused before anything is fetched', async () => {
    const { oauth, sent } = vendor();
    await expect(oauth.begin('mcp.vendor.test/mcp')).rejects.toMatchObject(refusedCode);
    expect(sent).toHaveLength(0);
  });

  test('resource metadata naming ANOTHER resource is refused (RFC 9728 §3.3)', async () => {
    await expect(
      vendor({}, { resource: 'https://evil.test/mcp' }).oauth.begin(MCP),
    ).rejects.toMatchObject(refusedCode);
    await expect(vendor({}, { resource: 42 }).oauth.begin(MCP)).rejects.toMatchObject(refusedCode);
  });

  test('the comparison is on the URL, not its spelling', async () => {
    const start = await vendor({}, { resource: 'HTTPS://MCP.vendor.test:443/mcp' }).oauth.begin(
      MCP,
    );
    expect(new URL(start.authorizeUrl).searchParams.get('resource')).toBe(MCP);
  });

  test('a refresh answer without refresh_token keeps the one sent (RFC 6749 §6)', async () => {
    const { handshake } = await vendor().oauth.begin(MCP);
    const answers = [
      { access_token: 'at-2', expires_in: 60 },
      { access_token: 'at-3', refresh_token: 'rt-2' },
    ];
    const oauth = mcpOAuthClient({
      clientId: CLIENT_ID,
      clientName: 'Demo',
      redirectUri: 'https://app.test/oauth/mcp/callback',
      dial: 'named',
      fetch: async () => Response.json(answers.shift()),
    });
    // The server kept `rt-1`: storing the answer must not overwrite it with nothing.
    expect(await oauth.refresh(handshake, 'rt-1')).toEqual({
      accessToken: 'at-2',
      refreshToken: 'rt-1',
      expiresIn: 60,
    });
    // A rotated one still wins.
    expect((await oauth.refresh(handshake, 'rt-1')).refreshToken).toBe('rt-2');
  });

  test('begin refuses an http: server URL and an http: issuer (loopback aside)', async () => {
    const plain = vendor();
    await expect(plain.oauth.begin('http://mcp.vendor.test/mcp')).rejects.toMatchObject(
      refusedCode,
    );
    // Refused before the metadata is asked for: whoever answers a cleartext fetch picks the issuer.
    expect(plain.sent).toHaveLength(0);
    const issuer = vendor({}, { authorization_servers: ['http://auth.vendor.test'] });
    await expect(issuer.oauth.begin(MCP)).rejects.toMatchObject(refusedCode);
    expect(issuer.sent.map((request) => request.url)).toEqual([
      'https://mcp.vendor.test/.well-known/oauth-protected-resource/mcp',
    ]);
  });

  test('a loopback http: server and issuer still discover, as a local MCP server needs', async () => {
    const local = 'http://127.0.0.1:8787';
    const oauth = mcpOAuthClient({
      clientId: 'demo',
      clientName: 'Demo',
      redirectUri: 'http://127.0.0.1:3000/callback',
      dial: 'named',
      fetch: async (url: string) =>
        url.includes('oauth-protected-resource')
          ? Response.json({ authorization_servers: [local] })
          : Response.json({
              issuer: local,
              authorization_endpoint: `${local}/authorize`,
              token_endpoint: `${local}/token`,
              code_challenge_methods_supported: ['S256'],
            }),
    });
    const start = await oauth.begin(`${local}/mcp`);
    expect(start.authorizeUrl).toStartWith(`${local}/authorize?`);
  });
});
