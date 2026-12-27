// The server half of client navigation. What is pinned: a router request a route may not answer
// runs NOTHING of the route (not its auth hook, not its handler), and a redirect answered to a
// router request is handed over as `204` + `x-ultimate-location` — the handler ran once, and
// nothing will ask it again. Failure cases first: they are the evidence GETs this exists for.

import { describe, expect, test } from 'bun:test';
import { nextAfterSignIn } from './auth-redirect';
import { defineHttpConfig } from './config';
import { locationFor, navigationGate, navigationPurpose, redirectForRouter } from './navigation';
import { redirect } from './response';
import type { Route, RouteNavigation } from './router';
import { httpServer } from './server';

const APP = 'web:app';
const soft = { 'x-ultimate-navigation': 'soft', 'x-ultimate-surface': APP };
const prefetch = { 'x-ultimate-navigation': 'prefetch', 'x-ultimate-surface': APP };
const at = (headers: Record<string, string> = {}, method = 'GET'): Request =>
  new Request('https://app.test/r/tok/d/1', { method, headers });
const URL_AT = new URL('https://app.test/r/tok/d/1');
const page = (patch: Partial<RouteNavigation> = {}): RouteNavigation => ({
  surface: APP,
  prefetch: false,
  ...patch,
});

describe('navigationGate — what a router request may not reach', () => {
  test('a prefetch of a route that did not opt in is an empty 204, never a redirect', () => {
    for (const nav of [undefined, page(), page({ surface: 'web:site' })]) {
      const answer = navigationGate(at(prefetch), 'GET', URL_AT, nav);
      expect(answer?.status).toBe(204);
      expect(answer?.headers.get('x-ultimate-location')).toBeNull();
      expect(answer?.headers.get('cache-control')).toBe('no-store');
    }
  });

  test('a soft visit to anything but a page of this surface is handed to the browser', () => {
    for (const nav of [undefined, page({ surface: 'admin:app' }), page({ surface: 'web:site' })]) {
      const answer = navigationGate(at(soft), 'GET', URL_AT, nav);
      expect(answer?.status).toBe(204);
      expect(answer?.headers.get('x-ultimate-location')).toBe('/r/tok/d/1');
    }
  });

  test('a router request that names no surface reaches no page', () => {
    const answer = navigationGate(at({ 'x-ultimate-navigation': 'soft' }), 'GET', URL_AT, page());
    expect(answer?.status).toBe(204);
  });

  test('a refresh is a visit to the gate: a page of this surface, asked for or not', () => {
    const refresh = { ...soft, 'x-ultimate-refresh': '1' };
    // The word an app reads for it is the one it always was.
    expect(navigationPurpose(at(refresh))).toBe('soft');
    expect(navigationGate(at(refresh), 'GET', URL_AT, page())).toBeUndefined();
    const elsewhere = navigationGate(at(refresh), 'GET', URL_AT, page({ surface: 'admin:app' }));
    expect(elsewhere?.headers.get('x-ultimate-location')).toBe('/r/tok/d/1');
  });

  test('passes: every non-router request, every POST, a soft visit, an opted-in prefetch', () => {
    expect(navigationGate(at(), 'GET', URL_AT, undefined)).toBeUndefined();
    expect(navigationGate(at(soft, 'POST'), 'POST', URL_AT, undefined)).toBeUndefined();
    expect(navigationGate(at(soft), 'GET', URL_AT, page())).toBeUndefined();
    expect(navigationGate(at(prefetch), 'GET', URL_AT, page({ prefetch: true }))).toBeUndefined();
  });
});

describe('locationFor — what x-ultimate-location says', () => {
  // Behind a TLS-terminating proxy this process sees `http://internal…`; the visitor is on https.
  const internal = new URL('http://www.example.com/r/tok/d/1');

  test('a target on this origin is its path, query and fragment — never a scheme to get wrong', () => {
    expect(locationFor(internal.href, internal)).toBe('/r/tok/d/1');
    expect(locationFor('/done?x=1#hecho', internal)).toBe('/done?x=1#hecho');
    expect(locationFor('../casos?page=2', internal)).toBe('/r/tok/casos?page=2');
  });

  test('a target on another origin is kept exactly as the app gave it', () => {
    expect(locationFor('https://pay.test/checkout?ref=7', internal)).toBe(
      'https://pay.test/checkout?ref=7',
    );
    // The public https origin is ANOTHER origin to a process that sees http: kept as written.
    expect(locationFor('https://www.example.com/panel', internal)).toBe(
      'https://www.example.com/panel',
    );
  });

  // The router `load`s what this header says, so a scheme that executes in the page is script in
  // the app's own origin whenever a redirect target is caller-influenced. Only http(s) leaves.
  test('a target that is not http(s) is never handed over — the requested URL is, as a path', () => {
    for (const target of [
      'javascript:void(0)',
      'JaVaScRiPt:void(0)',
      'data:text/html,x',
      'vbscript:x',
      'blob:https://app.test/1',
      'file:///etc/hosts',
    ]) {
      expect(locationFor(target, internal)).toBe('/r/tok/d/1');
    }
  });

  test('a target that will not parse at all falls back the same way, never a throw', () => {
    expect(locationFor('http://', internal)).toBe('/r/tok/d/1');
    expect(locationFor('https://[', new URL('http://a.test/x?y=1'))).toBe('/x?y=1');
  });
});

describe('redirectForRouter', () => {
  test('a 303 to a script scheme never surfaces in x-ultimate-location', () => {
    for (const target of ['javascript:void(0)', 'data:text/html,x', 'vbscript:x']) {
      const out = redirectForRouter(at(soft, 'POST'), redirect(target, 303), URL_AT);
      expect(out?.status).toBe(204);
      expect(out?.headers.get('x-ultimate-location')).toBe('/r/tok/d/1');
    }
  });

  test('a redirect to a router request becomes 204 + a same-origin PATH, cookies kept', () => {
    const answered = redirect('/done?x=1', 303);
    answered.headers.append('set-cookie', 'a=1; Path=/');
    answered.headers.append('set-cookie', 'b=2; Path=/');
    const out = redirectForRouter(at(soft, 'POST'), answered, URL_AT);
    expect(out?.status).toBe(204);
    expect(out?.headers.get('x-ultimate-location')).toBe('/done?x=1');
    expect(out?.headers.get('location')).toBeNull();
    expect(out?.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  test('another origin is handed over as is — the router lets the browser go there', () => {
    const out = redirectForRouter(at(soft), redirect('https://pay.test/checkout', 302), URL_AT);
    expect(out?.headers.get('x-ultimate-location')).toBe('https://pay.test/checkout');
  });

  test('left alone: a request the router did not make, and every non-redirect', () => {
    expect(redirectForRouter(at(), redirect('/x', 303), URL_AT)).toBeUndefined();
    expect(redirectForRouter(at(soft), new Response('ok'), URL_AT)).toBeUndefined();
  });
});

describe('through the pipeline', () => {
  const ran: string[] = [];
  const route = (path: string, navigation?: RouteNavigation): Route => ({
    method: 'GET',
    path,
    meta: { name: path, auth: 'public', ...(navigation === undefined ? {} : { navigation }) },
    handler: () => {
      ran.push(path);
      return path === '/go' ? redirect('/landing', 302) : new Response('<p>page</p>');
    },
  });
  const authenticated: string[] = [];
  const server = httpServer({
    routes: [
      route('/evidence'),
      route('/page', page()),
      route('/eager', page({ prefetch: true })),
      route('/go', page()),
    ],
    role: 'web',
    config: defineHttpConfig({ dev: true, buildId: 'b', rateLimit: { scope: 'process' } }),
    hooks: {
      authenticate: (request) => {
        authenticated.push(request.pathname);
        return null;
      },
    },
  });
  const hit = (path: string, headers: Record<string, string> = {}) =>
    server.fetch(new Request(`http://app.test${path}`, { headers }));

  test('a prefetch of an evidence GET runs neither the auth hook nor the handler', async () => {
    ran.length = 0;
    authenticated.length = 0;
    expect((await hit('/evidence', prefetch)).status).toBe(204);
    expect((await hit('/page', prefetch)).status).toBe(204);
    expect(ran).toEqual([]);
    expect(authenticated).toEqual([]);
  });

  test('a soft visit to it runs nothing and names itself; the real load then runs it once', async () => {
    ran.length = 0;
    const answer = await hit('/evidence', soft);
    expect(answer.status).toBe(204);
    expect(answer.headers.get('x-ultimate-location')).toBe('/evidence');
    expect(ran).toEqual([]);
    expect((await hit('/evidence')).status).toBe(200);
    expect(ran).toEqual(['/evidence']);
  });

  test('pages: swapped softly, prefetched only when they opted in', async () => {
    ran.length = 0;
    expect((await hit('/page', soft)).status).toBe(200);
    expect((await hit('/eager', prefetch)).status).toBe(200);
    expect(ran).toEqual(['/page', '/eager']);
  });

  test('behind a TLS proxy (the process sees http), the hand-back names no scheme at all', async () => {
    const answer = await server.fetch(
      new Request('http://www.example.com/evidence?t=1', {
        headers: { ...soft, 'x-forwarded-proto': 'https' },
      }),
    );
    expect(answer.headers.get('x-ultimate-location')).toBe('/evidence?t=1');
  });

  test('a redirect answered to the router is handed over after ONE execution', async () => {
    ran.length = 0;
    const answer = await hit('/go', soft);
    expect(answer.status).toBe(204);
    expect(answer.headers.get('x-ultimate-location')).toBe('/landing');
    expect(ran).toEqual(['/go']);
    // A browser's own request is untouched.
    expect((await hit('/go')).status).toBe(302);
  });
});

// A same-origin target whose PATHNAME starts `//` was emitted as `//evil.test/phish` — and the
// router resolves `x-ultimate-location` against the page (`new URL(location, url)`,
// `@ultimat3/render`'s navigation-fetch) and assigns the result to `window.location`. A
// scheme-relative path is another host. The redirect a document load follows was safe all along
// (`Location: /.//evil.test` resolves on this origin); only the router hand-over leaked.
describe('a same-origin target never reaches the router as a scheme-relative path', () => {
  const SIGNIN = new URL('https://app.test/signin');
  /** What the router does with the header, the way `navigation-fetch.ts` does it. */
  const clientLands = (header: string | null): string => new URL(header ?? '', SIGNIN).href;
  const SPELLINGS = [
    '/.//evil.test/phish',
    '/..//evil.test/phish',
    '/%2e//evil.test/phish',
    '/%2E%2E//evil.test/phish',
    '/a/..//evil.test/phish',
    '/./\\evil.test/phish',
    '/.\\/evil.test/phish',
  ];

  test.each(SPELLINGS)(
    'locationFor(%p) stays on this origin once the router resolves it',
    (target) => {
      expect(new URL(clientLands(locationFor(target, SIGNIN))).origin).toBe('https://app.test');
    },
  );

  test.each(SPELLINGS)(
    '?next=%p, signed in and handed to the router, lands on this origin',
    (raw) => {
      const next = nextAfterSignIn(raw, '/dashboard');
      const out = redirectForRouter(
        new Request(SIGNIN, { method: 'POST', headers: soft }),
        redirect(next, 303),
        SIGNIN,
      );
      expect(out?.status).toBe(204);
      expect(new URL(clientLands(out?.headers.get('x-ultimate-location') ?? null)).origin).toBe(
        'https://app.test',
      );
    },
  );

  test('a request path that is itself `//…` is handed back as a path on this origin', () => {
    const odd = new URL('https://app.test//evil.test/phish');
    const answer = navigationGate(new Request(odd, { headers: soft }), 'GET', odd, undefined);
    const header = answer?.headers.get('x-ultimate-location') ?? null;
    expect(new URL(clientLands(header)).origin).toBe('https://app.test');
    expect(new URL(clientLands(header)).pathname).toBe('//evil.test/phish');
  });

  // The whole server, and a handler that redirects to a caller-influenced path WITHOUT
  // `nextAfterSignIn` — the shape every other `setRedirect`/`redirect` caller could take.
  test('through the pipeline, a handler redirecting to `/.//evil.test` hands the router this origin', async () => {
    const server = httpServer({
      routes: [
        {
          method: 'POST',
          path: '/signin',
          meta: { name: 'signin', auth: 'public' },
          handler: () => redirect('/.//evil.test/phish', 303),
        },
      ],
      role: 'web',
      config: defineHttpConfig({ dev: true, buildId: 'b', rateLimit: { scope: 'process' } }),
    });
    const answer = await server.fetch(
      new Request('https://app.test/signin', { method: 'POST', headers: soft }),
    );
    expect(answer.status).toBe(204);
    const header = answer.headers.get('x-ultimate-location');
    expect(new URL(clientLands(header)).origin).toBe('https://app.test');
  });

  test('a legitimate deep link with a query and a fragment still round-trips untouched', () => {
    const next = nextAfterSignIn('/inbox/42?tab=unread&q=a%26b#reply', '/dashboard');
    expect(next).toBe('/inbox/42?tab=unread&q=a%26b#reply');
    const out = redirectForRouter(
      new Request(SIGNIN, { method: 'POST', headers: soft }),
      redirect(next, 303),
      SIGNIN,
    );
    expect(out?.headers.get('x-ultimate-location')).toBe('/inbox/42?tab=unread&q=a%26b#reply');
  });
});
