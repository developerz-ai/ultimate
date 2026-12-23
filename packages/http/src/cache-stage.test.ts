// A cookie on its way to one visitor is never on a response a shared cache may hand to the next one,
// however the route, the handler or the render mode described the body.
import { describe, expect, test } from 'bun:test';
import { defineHttpConfig } from './config';
import { assertInRequest } from './context';
import { httpPipeline } from './pipeline';
import { html, redirect } from './response';
import type { Route } from './router';
import { httpRouter } from './router';
import { setCookie } from './set-cookie';

const route = (
  path: string,
  handler: Route['handler'],
  meta: Partial<Route['meta']> = {},
): Route => ({
  method: 'GET',
  path,
  meta: { name: path.slice(1), auth: 'public', ...meta },
  handler,
});

const pipeline = httpPipeline({
  table: httpRouter([
    route('/plain', () => html('<h1>hi</h1>')),
    route('/default', () => {
      setCookie('cart', 'one-visitor');
      return html('<h1>hi</h1>');
    }),
    route('/sign-in', () => {
      setCookie('session', 'one-visitor');
      return redirect('/home', 303);
    }),
    route(
      '/hinted',
      () => {
        setCookie('cart', 'one-visitor');
        return html('<h1>hi</h1>');
      },
      { cache: { mode: 'public', maxAgeSeconds: 60, sMaxAgeSeconds: 3600, tags: ['post'] } },
    ),
    route('/own-response', () => {
      const headers = new Headers({
        'cache-control': 'public, s-maxage=30, stale-while-revalidate=300',
      });
      headers.append('set-cookie', 'cart=one-visitor; Path=/');
      return new Response('hi', { headers });
    }),
    route('/immutable', () => {
      setCookie('cart', 'one-visitor');
      return new Response('hi', {
        headers: { 'cache-control': 'public, max-age=31536000, immutable' },
      });
    }),
    route('/context-header', () => {
      setCookie('cart', 'one-visitor');
      assertInRequest('test').headers.set('cache-control', 'public, s-maxage=3600');
      return html('<h1>hi</h1>');
    }),
    route('/private-field', () => {
      setCookie('cart', 'one-visitor');
      return new Response('hi', {
        headers: { 'cache-control': 'public, s-maxage=3600, private="x-foo"' },
      });
    }),
    route('/cdn-directives', () => {
      setCookie('cart', 'one-visitor');
      return new Response('hi', {
        headers: {
          'cache-control': 'private, no-cache',
          'cdn-cache-control': 'public, max-age=3600',
          'cloudflare-cdn-cache-control': 'max-age=3600',
          'surrogate-control': 'max-age=3600',
        },
      });
    }),
    route('/no-transform', () => {
      setCookie('cart', 'one-visitor');
      return new Response('hi', { headers: { 'cache-control': 'no-cache, no-transform' } });
    }),
    route('/context-only', () => {
      assertInRequest('test').headers.set('cache-control', 'public, s-maxage=3600');
      return html('<h1>hi</h1>');
    }),
    route('/throws', () => {
      assertInRequest('test').headers.set('cache-control', 'public, s-maxage=3600');
      // A malformed escape: the runtime throws, as a handler's own bug would.
      return html(decodeURIComponent('%'));
    }),
    route('/own-private', () => {
      setCookie('cart', 'one-visitor');
      return new Response('hi', { headers: { 'cache-control': 'private, no-cache' } });
    }),
    route('/required-default', () => {
      setCookie('cart', 'one-visitor');
      return new Response('hi', { headers: { 'cache-control': 'no-store' } });
    }),
  ]),
  config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false, buildId: null }),
});

const get = (path: string): Promise<Response> =>
  pipeline.handle(new Request(`http://localhost${path}`), { role: 'web' });

describe('unit · a response that sets a cookie', () => {
  test.each([
    '/default',
    '/sign-in',
    '/hinted',
    '/own-response',
    '/immutable',
    '/context-header',
    '/private-field',
  ])('%s is private', async (path) => {
    const response = await get(path);
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.get('cache-control')).toBe('private, max-age=0');
    expect(response.headers.get('cache-tag')).toBeNull();
  });

  test.each([
    ['/own-private', 'private, no-cache'],
    ['/required-default', 'no-store'],
  ])('%s keeps the stricter header it declared', async (path, header) => {
    expect((await get(path)).headers.get('cache-control')).toBe(header);
  });

  test('no directive addressed to a CDN survives beside the cookie', async () => {
    const { headers } = await get('/cdn-directives');
    expect(headers.get('cache-control')).toBe('private, no-cache');
    for (const name of ['cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control']) {
      expect(headers.get(name), name).toBeNull();
    }
  });

  test('a directive that offers nothing is kept beside `private`', async () => {
    expect((await get('/no-transform')).headers.get('cache-control')).toBe(
      'private, no-cache, no-transform',
    );
  });

  test('a header written on the context is reviewed, and never reaches a refusal', async () => {
    const page = await get('/context-only');
    expect(page.headers.get('cache-control')).toBe('public, s-maxage=3600');
    expect(page.headers.get('vary')).toContain('cookie');
    const refused = await get('/throws');
    expect(refused.status).toBe(500);
    expect(refused.headers.get('cache-control') ?? 'none').not.toContain('public');
  });

  test('a page that sets none is still offered to a CDN', async () => {
    expect((await get('/plain')).headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=600',
    );
  });
});
