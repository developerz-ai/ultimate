/**
 * e2e — plan 101 slice 03, done-when: the reference app signs a person in through `oidcLogin`
 * against the framework's in-process issuer (`oidcDevIdp`), on a RUNNING app over a freshly SEEDED
 * database: start leg → the issuer's authorize leg → callback → a session, with no client
 * registered anywhere and no `x_users` row written by hand.
 *
 * Driven over HTTP with a cookie jar, redirects followed by hand — no browser, so no machine skips
 * it. Non-vacuous by construction: with no session a development request is the demo viewer, ada
 * (Acme), who may not read Tinta's post. The persona cookie names mara to the ISSUER only, so
 * reading that post afterwards can only be the session the callback minted.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { E2eApp } from '@ultimat3/testing';
import { E2E_APP_START_MS, E2E_APP_STOP_MS } from '@ultimat3/testing';
import { DEV_PERSONA_COOKIE } from '../app/auth/dev-sign-in';
import { POSTS, startPostly } from './fixtures/postly';

/** One hop as a browser makes it: the jar sent, the redirect NOT followed, the jar updated. */
async function hop(url: string, jar: Map<string, string>, base: string): Promise<Response> {
  const response = await fetch(url, {
    redirect: 'manual',
    headers: {
      cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
      origin: base,
      'sec-fetch-site': 'same-origin',
    },
    // A stalled app fails this read, not the whole e2e run (the raw-fetch guard).
    signal: AbortSignal.timeout(20_000),
  });
  for (const line of response.headers.getSetCookie()) {
    const pair = line.slice(0, line.indexOf(';'));
    const at = pair.indexOf('=');
    const value = pair.slice(at + 1);
    if (value === '') jar.delete(pair.slice(0, at));
    else jar.set(pair.slice(0, at), value);
  }
  return response;
}

/** Tinta's seeded post, asked for as whoever the jar is. */
const tintaPost = (app: E2eApp, jar: Map<string, string>): Promise<Response> => {
  const { id, orgId } = POSTS.offline;
  return hop(`${app.base}/_x/query/post-by-id?orgId=${orgId}&postId=${id}`, jar, app.base);
};

describe('signing in through OIDC against the development issuer', () => {
  let app: E2eApp;

  beforeAll(async () => {
    app = await startPostly();
  }, E2E_APP_START_MS);

  afterAll(async () => {
    await app?.stop();
  }, E2E_APP_STOP_MS);

  test('start, authorize, callback: a session for the seeded member, on a seed-only database', async () => {
    // Who the ISSUER signs in. The demo viewer never reads this cookie.
    const jar = new Map([[DEV_PERSONA_COOKIE, 'mara']]);
    // Before: no session, so the request is the demo viewer — ada, who is not in Tinta.
    expect((await tintaPost(app, jar)).ok).toBe(false);

    const started = await hop(`${app.base}/auth/sso/dev`, jar, app.base);
    expect(started.status).toBe(302);
    const authorize = started.headers.get('location') ?? '';
    expect(new URL(authorize).pathname).toBe('/_dev/idp/authorize');

    const consented = await hop(authorize, jar, app.base);
    expect(consented.status).toBe(302);
    const back = consented.headers.get('location') ?? '';
    expect(new URL(back).pathname).toBe('/auth/sso/dev/callback');

    const done = await hop(back, jar, app.base);
    expect(done.status).toBe(303);
    expect(done.headers.get('location')).toBe('/feed');

    // After: the same question, answered for mara — her org's post, by the session alone.
    const mine = await tintaPost(app, jar);
    expect(mine.status).toBe(200);
    expect(await mine.text()).toContain(POSTS.offline.id);
    // And the page a signed-in browser lands on renders for HER: mara reads Spanish, ada English.
    const feed = await hop(`${app.base}/feed`, jar, app.base);
    expect(feed.status).toBe(200);
    expect(await feed.text()).toContain('<html lang="es">');
    const anonymous = await hop(`${app.base}/feed`, new Map(), app.base);
    expect(await anonymous.text()).toContain('<html lang="en">');
  }, 90_000);
});
