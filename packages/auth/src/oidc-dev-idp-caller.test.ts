// The development issuer's authorize leg consents for whoever asks, so it answers this machine
// alone (#1783): under `x dev --host` a LAN device could sign in as any seeded member, admins too.

import { describe, expect, test } from 'bun:test';
import type { AuthRouteCaller } from './oauth-route';
import { oidcDevIdp } from './oidc-dev-idp';

const ORIGIN = 'http://localhost:3000';
const idp = oidcDevIdp({ origin: ORIGIN, env: { ULTIMATE_ENV: 'test' } });

const visit = (
  headers: Record<string, string>,
  caller?: AuthRouteCaller,
  base = ORIGIN,
): Promise<Response> => {
  const url = new URL(`${base}${idp.authorize.path}`);
  url.searchParams.set('client_id', idp.clientId);
  url.searchParams.set('redirect_uri', `${ORIGIN}/auth/sso/corp/callback`);
  url.searchParams.set('state', 's');
  return idp.authorize.handle(new Request(url, { headers }), caller);
};

const refusedAs = async (response: Response): Promise<unknown> => ({
  status: response.status,
  code: ((await response.json()) as { code?: unknown }).code,
  location: response.headers.get('location'),
});

describe('unit · oidcDevIdp authorize answers this machine alone', () => {
  test('a LAN caller is refused, however it names the host', async () => {
    for (const host of ['localhost:3000', '192.168.1.20:3000']) {
      expect(await refusedAs(await visit({ host }, { ip: '192.168.1.20' }))).toEqual({
        status: 403,
        code: 'X_FORBIDDEN',
        location: null,
      });
    }
  });

  test('a relayed caller is refused: the relay speaks for someone else', async () => {
    for (const relay of ['x-forwarded-for', 'forwarded', 'x-real-ip']) {
      const response = await visit({ host: 'localhost:3000', [relay]: '127.0.0.1' }, { ip: '::1' });
      expect([relay, response.status]).toEqual([relay, 403]);
    }
  });

  test('a host that is neither loopback nor the origin is refused: a rebound name', async () => {
    const response = await visit({ host: 'evil.example:3000' }, { ip: '127.0.0.1' });
    expect(response.status).toBe(403);
  });

  test('this machine through localhost, or in process, gets its code', async () => {
    for (const [host, caller] of [
      ['localhost:3000', { ip: '127.0.0.1' }],
      ['127.0.0.1:3000', { ip: '::1' }],
      ['localhost:3000', { ip: null }],
    ] as const) {
      const response = await visit({ host }, caller);
      expect([host, caller.ip, response.status]).toEqual([host, caller.ip, 302]);
    }
  });

  test('a mount that passes no caller keeps working: Host and relay are still read', async () => {
    expect((await visit({ host: 'localhost:3000' })).status).toBe(302);
    expect((await visit({ host: 'localhost:3000', 'x-forwarded-for': '10.0.0.9' })).status).toBe(
      403,
    );
  });

  test('the origin the app configured is its own host, loopback or not', async () => {
    const named = oidcDevIdp({ origin: 'http://app.test:3000', env: { ULTIMATE_ENV: 'test' } });
    const url = new URL(`http://app.test:3000${named.authorize.path}`);
    url.searchParams.set('client_id', named.clientId);
    url.searchParams.set('redirect_uri', 'http://app.test:3000/cb');
    const response = await named.authorize.handle(new Request(url), { ip: '127.0.0.1' });
    expect(response.status).toBe(302);
  });

  // A relative or unparsable origin is no issuer: refused where it is configured, as a coded
  // X_CONFIG_INVALID, never a raw TypeError out of the first authorize request.
  test('an origin that is not an absolute http(s) URL is refused at the call', () => {
    for (const origin of [
      '/dev',
      'localhost:3000',
      'ftp://files.test',
      // The issuer is `<origin>/_dev/idp`, which a query or hash would swallow.
      'http://localhost:3000?mode=dev',
      'http://localhost:3000/#top',
      'http://dev:secret@localhost:3000',
    ]) {
      expect([
        origin,
        (() => {
          try {
            oidcDevIdp({ origin, env: { ULTIMATE_ENV: 'test' } });
            return 'accepted';
          } catch (error) {
            return (error as { code?: string }).code;
          }
        })(),
      ]).toEqual([origin, 'X_CONFIG_INVALID']);
    }
  });

  test('a bare origin, with or without its trailing slash, is the issuer’s base', () => {
    for (const origin of [
      'http://localhost:3000',
      'http://localhost:3000/',
      'HTTP://LocalHost:3000',
    ]) {
      const idp = oidcDevIdp({ origin, env: { ULTIMATE_ENV: 'test' } });
      expect([origin, idp.issuer]).toEqual([origin, 'http://localhost:3000/_dev/idp']);
    }
  });

  // An app mounted under a path keeps it, as it did before origins were screened.
  test('a refused origin never reaches the cause, so its credentials are not printed', () => {
    try {
      oidcDevIdp({ origin: 'http://dev:hunter2@localhost:3000', env: { ULTIMATE_ENV: 'test' } });
      expect.unreachable('a credential-bearing origin was accepted');
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain('hunter2');
      expect(String((error as { cause?: unknown }).cause)).not.toContain('hunter2');
    }
  });

  test('a path in the origin stays the issuer’s base', () => {
    for (const origin of ['http://localhost:3000/app', 'http://localhost:3000/app/']) {
      const idp = oidcDevIdp({ origin, env: { ULTIMATE_ENV: 'test' } });
      expect([origin, idp.issuer]).toEqual([origin, 'http://localhost:3000/app/_dev/idp']);
    }
  });
});
