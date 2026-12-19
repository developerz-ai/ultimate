// The development issuer's own memory: an authorize hit nobody exchanges and a token nobody reads
// again must not grow the process for as long as `x dev` runs, and an unused code goes stale.

import { describe, expect, test } from 'bun:test';
import type { Clock } from '@ultimat3/core';
import { pkceChallenge } from './oauth';
import { type OidcDevIdp, oidcDevIdp } from './oidc-dev-idp';

const ORIGIN = 'https://app.test';
const REDIRECT = `${ORIGIN}/auth/sso/corp/callback`;
const VERIFIER = 'v'.repeat(43);
const START = Date.parse('2026-12-18T12:00:00.000Z');

/** A clock the test moves: the issuer reads it for a code's age. */
function movingClock(): Clock & { advance(ms: number): void } {
  let at = START;
  return {
    now: () => new Date(at),
    monotonic: () => at - START,
    advance(ms) {
      at += ms;
    },
  };
}

const issuerOn = (clock: Clock): OidcDevIdp =>
  oidcDevIdp({ origin: ORIGIN, clock, env: { ULTIMATE_ENV: 'test' } });

/** One browser visit to the authorize leg: the code it was redirected back with. */
async function authorize(idp: OidcDevIdp): Promise<string> {
  const url = new URL(`${ORIGIN}${idp.authorize.path}`);
  url.searchParams.set('client_id', idp.clientId);
  url.searchParams.set('redirect_uri', REDIRECT);
  url.searchParams.set('state', 'state-1');
  url.searchParams.set('nonce', 'nonce-1');
  url.searchParams.set('code_challenge', pkceChallenge(VERIFIER));
  const response = await idp.authorize.handle(new Request(url));
  return new URL(response.headers.get('location') ?? '').searchParams.get('code') ?? '';
}

const exchange = (idp: OidcDevIdp, code: string): Promise<Response> =>
  idp.fetch(`${idp.issuer}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      code,
      client_id: idp.clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }).toString(),
  });

const accessTokenOf = async (response: Response): Promise<string> =>
  ((await response.json()) as { access_token: string }).access_token;

const userinfo = (idp: OidcDevIdp, token: string): Promise<Response> =>
  idp.fetch(`${idp.issuer}/userinfo`, { headers: { authorization: `Bearer ${token}` } });

describe('unit · oidcDevIdp bounds what it remembers', () => {
  test('an unused code is good for 60 seconds, and refused after', async () => {
    const clock = movingClock();
    const idp = issuerOn(clock);
    const fresh = await authorize(idp);
    const stale = await authorize(idp);
    clock.advance(59_000);
    expect((await exchange(idp, fresh)).status).toBe(200);
    clock.advance(2_000);
    const refused = await exchange(idp, stale);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'invalid_grant' });
  });

  test('past 1,000 unexchanged codes the oldest is dropped, the newest still signs in', async () => {
    const idp = issuerOn(movingClock());
    const first = await authorize(idp);
    const second = await authorize(idp);
    let last = second;
    for (let visit = 2; visit < 1_001; visit += 1) last = await authorize(idp);
    expect((await exchange(idp, first)).status).toBe(400);
    expect((await exchange(idp, second)).status).toBe(200);
    expect((await exchange(idp, last)).status).toBe(200);
  });

  test('a stale code is swept by the next visit, whatever the count', async () => {
    const clock = movingClock();
    const idp = issuerOn(clock);
    const old = await authorize(idp);
    clock.advance(61_000);
    await authorize(idp);
    // Back inside the window by the clock, but already gone: the sweep removed it.
    clock.advance(-61_000);
    expect((await exchange(idp, old)).status).toBe(400);
  });

  test('past 1,000 access tokens the oldest stops answering userinfo', async () => {
    const idp = issuerOn(movingClock());
    const first = await accessTokenOf(await exchange(idp, await authorize(idp)));
    let last = first;
    for (let grant = 1; grant < 1_001; grant += 1) {
      last = await accessTokenOf(await exchange(idp, await authorize(idp)));
    }
    expect((await userinfo(idp, first)).status).toBe(401);
    expect((await userinfo(idp, last)).status).toBe(200);
  });

  test('an access token outlives its id token by nothing: refused after its expiry', async () => {
    const clock = movingClock();
    const idp = issuerOn(clock);
    const token = await accessTokenOf(await exchange(idp, await authorize(idp)));
    expect((await userinfo(idp, token)).status).toBe(200);
    clock.advance(301_000);
    expect((await userinfo(idp, token)).status).toBe(401);
  });
});

describe('oidcDevIdp key rotation stays bounded', () => {
  const kids = async (idp: OidcDevIdp): Promise<string[]> => {
    const body: unknown = await (await idp.fetch(`${idp.issuer}/jwks`, { method: 'GET' })).json();
    const keys = (body as { keys: { kid: string }[] }).keys;
    return keys.map((key) => key.kid);
  };

  // A retired key verifies the tokens it signed until they expire, and is dropped after that:
  // rotating for days must not grow every key set the issuer answers.
  test('a retired public key is served until its tokens expire, then dropped', async () => {
    const clock = movingClock();
    const idp = issuerOn(clock);
    await idp.rotateKey();
    await idp.rotateKey();
    expect(await kids(idp)).toEqual(['dev-key-1', 'dev-key-2']);
    clock.advance(301_000);
    // Key 1 retired over 300 s ago; key 2 signed until this rotation, so its tokens still verify.
    await idp.rotateKey();
    expect(await kids(idp)).toEqual(['dev-key-2', 'dev-key-3']);
    for (let at = 0; at < 20; at += 1) {
      clock.advance(301_000);
      await idp.rotateKey();
    }
    expect(await kids(idp)).toEqual(['dev-key-22', 'dev-key-23']);
    clock.advance(301_000);
    expect(await kids(idp)).toEqual(['dev-key-23']);
  });
});

describe('oidcDevStore reads time on the monotonic clock', () => {
  // A wall clock stepped back must not make a newer entry expire before the oldest one.
  test('a backward wall-clock step neither expires nor keeps an entry early', async () => {
    const { oidcDevStore } = await import('./oidc-dev-store');
    let wall = START;
    let mono = 0;
    const clock: Clock = { now: () => new Date(wall), monotonic: () => mono };
    const store = oidcDevStore<string>(clock, 1_000);
    store.put('a', 'first');
    wall -= 10_000;
    mono += 500;
    store.put('b', 'second');
    mono += 600;
    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBe('second');
    mono += 500;
    expect(store.get('b')).toBeUndefined();
  });
});
