import { describe, expect, test } from 'bun:test';
import { errorDocsUrl } from '@ultimat3/core';
import { bodyInvalid } from './errors';
import {
  addVary,
  applyCacheHeaders,
  applySecurityHeaders,
  cacheControl,
  html,
  jsonResponse,
  noContent,
  problem,
  redirect,
  stream,
  textResponse,
} from './response';
import { DEFAULT_SECURITY, responseSecurityHeaders } from './security-headers';

describe('constructors', () => {
  test('html, text and json declare their BYTES, not their characters', () => {
    // Multi-byte on purpose: `body.length` counts UTF-16 units and would under-declare.
    const markup = 'héllo€€';
    const bytes = String(new TextEncoder().encode(markup).byteLength);
    expect(markup.length).not.toBe(Number(bytes));
    expect(html(markup).headers.get('content-length')).toBe(bytes);
    expect(textResponse(markup).headers.get('content-length')).toBe(bytes);
    const json = JSON.stringify({ name: markup });
    expect(jsonResponse({ name: markup }).headers.get('content-length')).toBe(
      String(new TextEncoder().encode(json).byteLength),
    );
  });

  test('a length the caller set stands, and a type the caller set stands beside it', () => {
    const answer = textResponse('body{}', {
      headers: { 'content-length': '99', 'content-type': 'text/css' },
    });
    expect(answer.headers.get('content-length')).toBe('99');
    expect(answer.headers.get('content-type')).toBe('text/css');
  });

  test('a status that carries no content declares no length', () => {
    expect(html('', { status: 304 }).headers.has('content-length')).toBe(false);
    expect(textResponse('', { status: 204 }).headers.has('content-length')).toBe(false);
  });

  // `JSON.stringify` answers `undefined` for a value it cannot render, whatever its type says.
  test('a json body that stringifies to nothing still answers, with no length', () => {
    const answer = jsonResponse(undefined);
    expect(answer.status).toBe(200);
    expect(answer.headers.has('content-length')).toBe(false);
  });

  test('stream never declares a length', () => {
    expect(stream(new Blob(['x']).stream()).headers.has('content-length')).toBe(false);
  });

  test('json and text set a charset', async () => {
    const response = jsonResponse({ ok: true });
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.json()).toEqual({ ok: true });
    expect(textResponse('hi').headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  test('noContent and redirect have no body', () => {
    expect(noContent().status).toBe(204);
    const moved = redirect('/login', 303);
    expect(moved.status).toBe(303);
    expect(moved.headers.get('location')).toBe('/login');
  });
});

describe('problem()', () => {
  test('renders an UltimateError as application/problem+json with code/cause/fix/docs', async () => {
    const response = problem(bodyInvalid('/posts', ['title: required']), {
      instance: '/posts',
      requestId: 'req-7',
    });

    expect(response.status).toBe(422);
    expect(response.headers.get('content-type')).toBe('application/problem+json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');

    const body = (await response.json()) as Record<string, unknown>;
    expect(body['code']).toBe('X_BODY_INVALID');
    expect(body['cause']).toContain('title: required');
    expect(body['fix']).toBe(
      'x routes --surface api --json   # find /posts, a runtime.ts route, then send a body its meta.input schema accepts',
    );
    expect(body['docs']).toBe(errorDocsUrl('X_BODY_INVALID'));
    expect(body['status']).toBe(422);
    expect(body['instance']).toBe('/posts');
    expect(body['requestId']).toBe('req-7');
  });

  test('extra headers are merged (Retry-After for a limited request)', () => {
    const response = problem(bodyInvalid('/x', ['bad']), { headers: { 'retry-after': '30' } });
    expect(response.headers.get('retry-after')).toBe('30');
  });
});

describe('cache headers', () => {
  test('directives per mode', () => {
    expect(cacheControl({ mode: 'no-store' })).toBe('no-store');
    expect(cacheControl({ mode: 'private', maxAgeSeconds: 30 })).toBe('private, max-age=30');
    expect(
      cacheControl({
        mode: 'public',
        maxAgeSeconds: 0,
        sMaxAgeSeconds: 60,
        staleWhileRevalidateSeconds: 600,
      }),
    ).toBe('public, max-age=0, s-maxage=60, stale-while-revalidate=600');
    expect(cacheControl({ mode: 'immutable', maxAgeSeconds: 100 })).toBe(
      'public, max-age=100, immutable',
    );
  });

  test('tags travel with the response so a purge can target them', () => {
    const response = applyCacheHeaders(textResponse('body'), {
      mode: 'public',
      sMaxAgeSeconds: 10,
      tags: ['post:1', 'feed'],
    });
    // The two headers a CDN reads — Fastly's `Surrogate-Key` (space-separated) and Cloudflare's
    // `Cache-Tag` (comma-separated). `x-cache-tags` was read by neither, so every purge by tag
    // "succeeded" and cleared nothing.
    expect(response.headers.get('surrogate-key')).toBe('post:1 feed');
    expect(response.headers.get('cache-tag')).toBe('post:1,feed');
    expect(response.headers.get('x-cache-tags')).toBeNull();
    // Every ambient input a server render reads, in `SHARED_CACHE_VARY`'s own order: `ctx.tz`
    // comes off a header too, and a date formatted in it is as visitor-specific as the locale.
    expect(response.headers.get('vary')).toBe('accept-language, cookie, x-timezone');
  });

  test('a per-user response carries no surrogate keys, since no CDN holds it', () => {
    const response = applyCacheHeaders(textResponse('body'), { mode: 'private', tags: ['post:1'] });
    expect(response.headers.get('surrogate-key')).toBeNull();
    expect(response.headers.get('cache-tag')).toBeNull();
  });

  // The `cache-headers` stage REWRITES a handler's shared `cache-control` to private for a
  // signed-in visitor (`cache-stage.ts`). The purge keys the handler wrote beside it — an `isr`
  // document's — stayed on what is now a per-user document.
  test('rewriting a response to private or no-store strips the purge keys it already carried', () => {
    for (const hint of [{ mode: 'private', maxAgeSeconds: 0 }, { mode: 'no-store' }] as const) {
      const keyed = textResponse('body');
      keyed.headers.set('surrogate-key', 'post e:post');
      keyed.headers.set('cache-tag', 'post,e:post');
      const response = applyCacheHeaders(keyed, hint);
      expect(response.headers.get('surrogate-key')).toBeNull();
      expect(response.headers.get('cache-tag')).toBeNull();
    }
  });

  test('a shared hint with no tags of its own leaves a handler’s keys alone', () => {
    const keyed = textResponse('body');
    keyed.headers.set('surrogate-key', 'post e:post');
    const response = applyCacheHeaders(keyed, { mode: 'public', sMaxAgeSeconds: 60 });
    expect(response.headers.get('surrogate-key')).toBe('post e:post');
  });

  // Without `cookie` in the key, a shared cache stores one visitor's signed-in render of a public
  // page under the URL alone and hands it to the next visitor.
  test('a shared-cacheable response is keyed on the cookie by default', () => {
    const response = applyCacheHeaders(textResponse('body'), {
      mode: 'public',
      sMaxAgeSeconds: 60,
    });
    expect(response.headers.get('vary')?.split(', ')).toContain('cookie');
  });

  test("an explicit vary is the caller's to own, and private needs no cookie key", () => {
    expect(
      applyCacheHeaders(textResponse('body'), { mode: 'public', vary: ['accept'] }).headers.get(
        'vary',
      ),
    ).toBe('accept');
    expect(
      applyCacheHeaders(textResponse('body'), { mode: 'private', maxAgeSeconds: 0 }).headers.get(
        'vary',
      ),
    ).toBeNull();
  });
});

/**
 * A `cache-control` age is RFC-9111 delta-seconds: `1*DIGIT`. `max-age=NaN` is not a smaller age
 * and not a bigger one — it is an unparseable directive, and a conforming cache IGNORES a
 * directive it cannot parse, so the response silently falls back to HEURISTIC caching instead of
 * the age the hint declared. `??` guards nullish and `NaN` is not nullish, so a hint computed from
 * a timestamp difference or read from an env value arrives here intact.
 *
 * This runs on the response path, so the repair is TOTAL rather than a throw: a bad cache hint
 * must not become a 500.
 */
describe('cacheControl never emits a directive a cache cannot parse', () => {
  const AGE = /^[a-z-]+(?:=\d+)?(?:, [a-z-]+(?:=\d+)?)*$/;

  test('a NaN max-age becomes the safe age, never the token NaN', () => {
    const value = cacheControl({ mode: 'public', maxAgeSeconds: Number.NaN });
    expect(value).toMatch(AGE);
    expect(value).toContain('max-age=0');
  });

  test('a NaN s-maxage is dropped, so the shared cache falls back to max-age', () => {
    const value = cacheControl({
      mode: 'public',
      maxAgeSeconds: 0,
      sMaxAgeSeconds: Number.NaN,
      staleWhileRevalidateSeconds: 600,
    });
    expect(value).toMatch(AGE);
    expect(value).not.toContain('s-maxage');
    expect(value).toContain('stale-while-revalidate=600');
  });

  test('a NaN stale-while-revalidate is dropped rather than emitted', () => {
    const value = cacheControl({
      mode: 'public',
      maxAgeSeconds: 30,
      staleWhileRevalidateSeconds: Number.NaN,
    });
    expect(value).toBe('public, max-age=30');
  });

  test('an immutable hint with a non-finite age revalidates rather than guessing a year', () => {
    const value = cacheControl({ mode: 'immutable', maxAgeSeconds: Number.POSITIVE_INFINITY });
    expect(value).toMatch(AGE);
    expect(value).toBe('public, max-age=0, immutable');
  });

  test('a negative or fractional age is a directive too, and is refused the same way', () => {
    expect(cacheControl({ mode: 'private', maxAgeSeconds: -1 })).toBe('private, max-age=0');
    expect(cacheControl({ mode: 'private', maxAgeSeconds: 1.5 })).toBe('private, max-age=0');
  });

  test('the response that carries it is still built, never a 500', () => {
    const response = applyCacheHeaders(textResponse('body'), {
      mode: 'public',
      maxAgeSeconds: Number.NaN,
    });
    expect(response.headers.get('cache-control')).toMatch(AGE);
  });
});

describe('addVary', () => {
  test('a long list keeps its order, and each name once', () => {
    const names = Array.from({ length: 40 }, (_, at) => `x-dimension-${at}`);
    const response = new Response('x', { headers: { vary: [...names, ...names, ''].join(', ') } });
    addVary(response, ['x-dimension-3', 'origin']);
    expect(response.headers.get('vary')).toBe([...names, 'origin'].join(', '));
  });

  test('adds each dimension once, keeps the order it found, and drops empty members', () => {
    const response = new Response('x', { headers: { vary: 'origin, cookie, ' } });
    addVary(response, ['cookie', 'accept-language', 'accept-language']);
    expect(response.headers.get('vary')).toBe('origin, cookie, accept-language');
  });

  test('a Vary that already names every dimension is left exactly as it was', () => {
    const response = new Response('x', { headers: { vary: 'origin, cookie' } });
    addVary(response, ['cookie']);
    expect(response.headers.get('vary')).toBe('origin, cookie');
    const fresh = addVary(new Response('x'), ['origin']);
    expect(fresh.headers.get('vary')).toBe('origin');
  });
});

describe('applySecurityHeaders', () => {
  test('stamps every header, keeps a handler CSP beside the app one and its no-referrer', () => {
    const response = new Response('x', {
      headers: { 'content-security-policy': 'sandbox', 'referrer-policy': 'no-referrer' },
    });
    applySecurityHeaders(response, DEFAULT_SECURITY, true);
    const expected = responseSecurityHeaders(DEFAULT_SECURITY, true);
    expect(response.headers.get('content-security-policy')).toBe(
      `sandbox, ${expected['content-security-policy']}`,
    );
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-content-type-options')).toBe(
      expected['x-content-type-options'] ?? null,
    );
  });

  test('builds its entries once per config and scheme, never per response', () => {
    const config = { ...DEFAULT_SECURITY };
    applySecurityHeaders(new Response('x'), config, false);
    const real = Object.entries;
    let calls = 0;
    Object.entries = ((value: object) => {
      calls += 1;
      return real(value);
    }) as typeof Object.entries;
    try {
      for (let index = 0; index < 5; index += 1) {
        applySecurityHeaders(new Response('x'), config, false);
      }
    } finally {
      Object.entries = real;
    }
    expect(calls).toBe(0);
  });
});
