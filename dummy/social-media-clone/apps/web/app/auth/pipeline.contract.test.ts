// contract — the whole authorization chain, driven over HTTP: POST the sign-in form, take the
// `Set-Cookie` off the response, present it, and read a gated page back.
//
// It runs the REAL pipeline — the app's own action routes and page routes, `devHooks()`, and
// `@ultimat3/http`'s stage list — because every bug this file exists to catch was a green unit test
// over code with no caller. `viewerFor` was correct and unreachable, `configureAuthenticator` was
// exported and never called, `member` was granted nothing. Asserting a resolver in isolation
// proves the resolver; only a request proves it is wired.

import { resolve } from 'node:path';
import { db, seedDemo } from '@social-media-clone/db';
import { listActions, toRoute } from '@ultimat3/action';
import { appRoutes, devHooks, loadApp } from '@ultimat3/cli';
import { REPLAYED_HEADER } from '@ultimat3/core';
import type { Pipeline } from '@ultimat3/http';
import {
  configuredAuthenticator,
  defineHttpConfig,
  httpPipeline,
  httpRouter,
} from '@ultimat3/http';
import { beforeAll, contractTest, expect } from '@ultimat3/testing';
import { blockPerson } from '../friends/service';
import { addParticipant } from '../messages/repo';

const ROOT = resolve(import.meta.dir, '../../../..');
const ORIGIN = 'http://app.test';

/** The gated pages a signed-in demo user lands on. Every one of them 500'd or 403'd. */
const GATED = ['/dashboard', '/friends', '/messages', '/notifications'] as const;

let pipeline: Pipeline;

const call = async (path: string, init?: RequestInit): Promise<Response> =>
  await pipeline.handle(new Request(`${ORIGIN}${path}`, init), { role: 'web' });

/** The cookie a browser would keep, in the form it would send back. */
const cookieOf = (response: Response): string => {
  const header = response.headers.get('set-cookie');
  expect(header).not.toBeNull();
  return (header ?? '').split(';')[0] ?? '';
};

const signIn = async (handle: string, password: string): Promise<string> => {
  const response = await call('/api/sessions/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle, password }),
  });
  expect(response.status).toBe(200);
  return cookieOf(response);
};

beforeAll(async () => {
  await seedDemo();
  // The app's own boot: this is what calls `configureAuthenticator()`, declares every permission
  // and defines every role. Nothing below reaches into the app to wire anything by hand — a test
  // that wired the authenticator itself would pass with production still unwired.
  await loadApp(ROOT);
  pipeline = httpPipeline({
    table: httpRouter([...listActions().map(toRoute), ...appRoutes({ buildId: 'test' })]),
    hooks: devHooks(),
    // One process, said out loud: `defineHttpConfig` refuses to guess where the limiter keeps its
    // counters, and this pipeline is a single in-test server with nothing to share them with.
    config: defineHttpConfig({
      signInPath: '/signin',
      buildId: 'test',
      rateLimit: { scope: 'process' },
    }),
  });
  // `loadApp` walks this app's whole module graph — ~2.7s alone, and the four contract files
  // that do it run while every other suite competes for the same cores, so the 5000ms bun
  // gives a hook is a coin flip rather than a budget. Booting the app IS the fixture here,
  // so the timeout is what moves. Raised across all four together: they share one cost, and
  // raising the one seen failing only relocates the failure to whichever shard the others
  // land in.
}, 30_000);

contractTest('the app configured an authenticator — without it every request is anonymous', () => {
  // The condition, not the consequence. `hooks.authenticate` absent is a server where a valid
  // cookie means nothing, and every assertion below would fail with a misleading 401.
  expect(configuredAuthenticator()).toBeDefined();
});

contractTest('a signed-in member reaches every gated page, cookie only', async () => {
  const cookie = await signIn('user', 'user');
  for (const path of GATED) {
    const response = await call(path, { headers: { cookie, accept: 'text/html' } });
    expect({ path, status: response.status }).toEqual({ path, status: 200 });
    // A gated page must never be shared-cacheable, whatever its route said.
    expect(response.headers.get('cache-control')).toContain('no-store');
  }
});

contractTest('the same pages refuse a BROWSER with no cookie, by redirect', async () => {
  for (const path of GATED) {
    const response = await call(path, { headers: { accept: 'text/html' } });
    expect({ path, status: response.status }).toEqual({ path, status: 303 });
    // `?next=` is the round trip: the sign-in page sends the browser back where it was going.
    expect(response.headers.get('location')).toContain(`/signin?next=${encodeURIComponent(path)}`);
  }
});

contractTest('the same pages refuse an AGENT with no cookie, by problem document', async () => {
  for (const path of GATED) {
    const response = await call(path, { headers: { accept: 'application/json' } });
    expect({ path, status: response.status }).toEqual({ path, status: 401 });
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const body = (await response.json()) as { readonly code?: string };
    expect(body.code).toBe('X_UNAUTHENTICATED');
  }
});

contractTest('a cookie nobody issued is refused exactly like no cookie at all', async () => {
  const response = await call('/friends', {
    headers: { cookie: 'smc_session=not-a-token-anybody-minted', accept: 'application/json' },
  });
  expect(response.status).toBe(401);
});

contractTest('signing out revokes the row, and the SAME cookie stops working', async () => {
  const cookie = await signIn('user', 'user');
  expect((await call('/friends', { headers: { cookie, accept: 'text/html' } })).status).toBe(200);

  // The only CREDENTIALED write in this file, so the only call the CSRF stage judges: an unsafe
  // method riding an ambient cookie must prove same-origin. A browser sends both of these on its
  // own; a test that omitted them would be asserting the refusal, not the sign-out.
  const out = await call('/api/sessions/destroy', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ confirm: 'sign-out' }),
  });
  expect(out.status).toBe(200);
  // Not decoration: `revoked: false` was the honest report of a sign-out that could not read the
  // cookie it was meant to revoke, and the row outlived the browser that forgot it.
  expect(await out.json()).toMatchObject({ ok: true, revoked: true });

  const after = await call('/friends', { headers: { cookie, accept: 'application/json' } });
  expect(after.status).toBe(401);
});

/**
 * Every auth action is submitted by a NATIVE form — nothing on `site/` hydrates — so every one of
 * them must answer a browser with a redirect and an agent with the output schema.
 *
 * The table is the point. `createSession` and `createAccount` got the split and `destroySession`
 * did not, so signing out really revoked the session and then left the reader looking at
 * `{"ok":true,"next":"/","revoked":true}` in the viewport. A per-action decision is a decision
 * somebody forgets; asserting all three together is what makes forgetting the fourth impossible.
 */
const FORM_POSTS = [
  { path: '/api/sessions/create', body: 'handle=user&password=user', lands: '/feed' },
  {
    path: '/api/accounts/create',
    body: 'handle=freshone&displayName=Fresh+One&email=fresh%40demo.test&password=hunter2hunter2',
    lands: '/feed',
  },
  { path: '/api/sessions/destroy', body: 'confirm=sign-out', lands: '/' },
] as const;

/**
 * Where a 303 lands: `null` unless it is a path on this site, and without the submission's id
 * (`x_answer`), which names its flash cookie. Every other part of the target is compared.
 */
const landingOf = (response: Response): string | null => {
  const location = response.headers.get('location');
  if (location === null || !location.startsWith('/') || location.startsWith('//')) return null;
  const to = new URL(location, ORIGIN);
  to.searchParams.delete('x_answer');
  return `${to.pathname}${to.search}`;
};

for (const form of FORM_POSTS) {
  contractTest(`${form.path} redirects a browser instead of printing JSON at it`, async () => {
    const response = await call(form.path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
      body: form.body,
    });
    expect({ path: form.path, status: response.status }).toEqual({
      path: form.path,
      status: 303,
    });
    expect(landingOf(response)).toBe(form.lands);
  });
}

contractTest('an agent still gets the output schema from every one of them', async () => {
  for (const form of FORM_POSTS) {
    const response = await call(form.path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.body.replace('freshone', 'freshtwo').replace('fresh%40', 'fresh2%40'),
    });
    expect({ path: form.path, status: response.status }).toEqual({
      path: form.path,
      status: 200,
    });
    expect(response.headers.get('content-type')).toContain('application/json');
  }
});

contractTest('a wrong password lands back on the form, its code in a flash', async () => {
  // `createSession` declares `native`: a refusal — a 401 included, which is not "no session" but
  // "these credentials" — goes back to the form's own page (the `Referer`, `?next=` intact), and
  // the code rides in the one-read flash `site/signin`'s `load` renders. Never the password.
  const response = await call('/api/sessions/create', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'text/html',
      origin: ORIGIN,
      referer: `${ORIGIN}/signin?next=%2Fmessages`,
    },
    body: 'handle=user&password=not-the-password',
  });
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toStartWith('/signin?next=%2Fmessages&x_answer=');
  const flash = response.headers.getSetCookie().find((line) => line.startsWith('x_action_answer_'));
  expect(decodeURIComponent(flash ?? '')).toContain('"code":"X_AUTH_CREDENTIALS_INVALID"');
  expect(decodeURIComponent(flash ?? '')).not.toContain('not-the-password');
});

/** What a browser posts for the form at `action`: its hidden fields, and what the person typed. */
const formOn = (html: string, action: string, typed: Record<string, string> = {}): string => {
  const form = html.split('<form').find((part) => part.includes(`action="${action}"`)) ?? '';
  const body = new URLSearchParams(typed);
  for (const [, name, value] of form
    .slice(0, form.indexOf('</form>'))
    .matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
    body.append(name ?? '', value ?? '');
  }
  return body.toString();
};

contractTest('a double click on any signed-in screen is one submission', async () => {
  const cookie = await signIn('user', 'user');
  const idOf = async (handle: string): Promise<string> =>
    (await db.users.where({ handle }).one())?.id ?? handle;
  const [me, asker, blocked] = [await idOf('user'), await idOf('kenji'), await idOf('mara')];
  const room = crypto.randomUUID();
  await db.conversations.insert({ id: room, kind: 'direct' });
  for (const member of [me, asker]) await addParticipant(room, member);
  // Kenji's request is the seed's; the block is this test's.
  await blockPerson(me, blocked, new Date());
  const screens = [
    { page: `/messages/${room}`, action: '/api/messages/send', typed: { body: 'once' } },
    { page: '/friends', action: '/api/friends/respond', typed: {} },
    { page: '/friends', action: '/api/users/unblock', typed: {} },
  ];
  for (const { page, action, typed } of screens) {
    const html = await (await call(page, { headers: { cookie, accept: 'text/html' } })).text();
    const press = (): Promise<Response> =>
      call(action, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'text/html',
          origin: ORIGIN,
          referer: `${ORIGIN}${page}`,
          cookie,
        },
        body: formOn(html, action, typed),
      });
    const both = await Promise.all([press(), press()]);
    expect({ action, landed: both.map(landingOf) }).toEqual({ action, landed: [page, page] });
    // One ran; the other was told where it landed, and ran nothing.
    expect(both.map((one) => one.headers.get(REPLAYED_HEADER)).sort()).toEqual(['0', '1']);
  }
  expect(await db.messages.where({ conversationId: room }).limit(10).all()).toHaveLength(1);
});
