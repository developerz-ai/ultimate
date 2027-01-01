// The two headers a worker that must be replaceable depends on, and the paths it is mounted at.
// Through a real `UltimateRequest` and a real `RequestContext`, `pwa-artifacts.test.ts`'s shape.

import { describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import {
  defineHttpConfig,
  httpPipeline,
  httpRouter,
  requestContext,
  UltimateRequest,
} from '@ultimat3/http';
import { routeDescriptor } from '../e2e/route-descriptor-fixture';
import { islandBundle } from './island-bundle';
import type { PwaArtifacts } from './pwa-artifacts';
import { styleBundleOf } from './style-bundle';
import type { ServiceWorkerArtifacts } from './sw-artifacts';
import { SERVICE_WORKER_PATH, SW_REGISTER_PATH, serviceWorkerArtifacts } from './sw-artifacts';
import { serviceWorkerRoutes } from './sw-routes';

const BUILD_ID = 'build-7';

const pwa = (patch: Partial<PwaArtifacts> = {}): PwaArtifacts => ({
  body: '{}',
  head: '<link rel="manifest" href="/manifest.webmanifest">',
  manifests: [],
  headFor: () => '<link rel="manifest" href="/manifest.webmanifest">',
  offline: {
    fallback: '/offline',
    image: null,
    font: null,
    neverCache: [],
    personalPages: 'never',
  },
  backgroundSync: false,
  push: false,
  locales: { routed: ['en'], fallback: 'en' },
  ...patch,
});

const ROUTES = [
  routeDescriptor({ path: '/', surface: 'site', mode: 'static', offline: 'precache' }),
  routeDescriptor({ path: '/offline', surface: 'site', mode: 'static', offline: 'precache' }),
  routeDescriptor({ path: '/feed', surface: 'app', mode: 'ssr', offline: 'runtime' }),
  routeDescriptor({ path: '/api/posts', surface: 'api', mode: 'ssr', offline: 'network-only' }),
  routeDescriptor({ path: '/shared/x', surface: 'shared', mode: 'ssr', offline: 'network-only' }),
];

const build = (patch: Partial<PwaArtifacts> = {}): ServiceWorkerArtifacts => {
  const built = serviceWorkerArtifacts({
    pwa: pwa(patch),
    buildId: BUILD_ID,
    routes: ROUTES,
    islands: islandBundle([]),
    styles: styleBundleOf([]),
  });
  if (built === undefined) expect.unreachable('an app with a fallback got no service worker');
  return built;
};

describe('serviceWorkerRoutes', () => {
  const routes = serviceWorkerRoutes(build());

  test('mounts both files, public, at the paths the head and the register script name', () => {
    expect(routes.map((route) => route.path)).toEqual([SERVICE_WORKER_PATH, SW_REGISTER_PATH]);
    // A browser fetches a worker before anyone has signed in, and an app that needs a session to
    // describe its own offline behaviour has none.
    expect(routes.every((route) => route.meta.auth === 'public')).toBe(true);
  });

  /** As the container answers it: through the whole pipeline, `compress` last. */
  const answered = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
    httpPipeline({
      table: httpRouter([...routes]),
      config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false }),
      hooks: {},
    }).handle(new Request(`http://app.test${path}`, { headers }), { role: 'web' });

  /**
   * A browser asks for it on every navigation and after five minutes in an open tab. `private`, with
   * no ETag, each of those was the whole file, and plain: 46 kB in an adopter's app, 11 kB coded.
   */
  test('sw.js is asked about every time, and sent only when it changed', async () => {
    const whole = await answered(SERVICE_WORKER_PATH);
    expect(whole.status).toBe(200);
    // Kept, but never used unasked: a copy that is would be a worker that cannot be replaced.
    expect(whole.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    // Without it the browser refuses to let a worker served from `/` control `/` — the failure
    // `assertScope` cannot see, because the scope a REGISTRATION asks for has to be allowed by the
    // script's own response and not only by its path.
    expect(whole.headers.get('service-worker-allowed')).toBe('/');
    expect(whole.headers.get('content-type')).toContain('javascript');
    expect(whole.headers.get('content-length')).toBe(
      String((await whole.clone().arrayBuffer()).byteLength),
    );

    for (const coding of ['gzip', 'zstd']) {
      const coded = await answered(SERVICE_WORKER_PATH, { 'accept-encoding': coding });
      expect(coded.headers.get('content-encoding')).toBe(coding);
      const etag = coded.headers.get('etag');
      if (etag === null) return expect.unreachable('the worker carries no ETag');
      const again = await answered(SERVICE_WORKER_PATH, {
        'accept-encoding': coding,
        'if-none-match': etag,
      });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');
      // A browser takes a 304's headers over into the copy that it keeps.
      expect(again.headers.get('service-worker-allowed')).toBe('/');
    }
  });

  // The browser sends the session with it, and an answer to somebody in particular is never coded.
  test('both are the same file for a signed-in visitor, whose session is not asked for', async () => {
    let asked = 0;
    const pipeline = httpPipeline({
      table: httpRouter([...routes]),
      config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false }),
      hooks: {
        authenticate: () => {
          asked += 1;
          return userActor({ id: 'ada', roles: [], scopes: [], permissions: [] });
        },
      },
    });
    for (const path of [SERVICE_WORKER_PATH, SW_REGISTER_PATH]) {
      const request = new Request(`http://app.test${path}`, { headers: { cookie: 'session=ada' } });
      const response = await pipeline.handle(request, { role: 'web' });
      expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    }
    expect(asked).toBe(0);
  });

  test('a build that changed the worker answers the old ETag with the new one', async () => {
    const before = (await answered(SERVICE_WORKER_PATH)).headers.get('etag');
    if (before === null) return expect.unreachable('the worker carries no ETag');
    const next = serviceWorkerRoutes({ ...build(), source: `${build().source}// next` })[0];
    if (next === undefined) return expect.unreachable('the sw route was not mounted');
    const url = new URL(`http://app.test${SERVICE_WORKER_PATH}`);
    const config = defineHttpConfig({ rateLimit: { scope: 'process' } });
    const ctx = requestContext({ url, method: 'GET', role: 'web', config });
    const request = new Request(url, { headers: { 'if-none-match': before } });
    const response = await next.handler(new UltimateRequest(request, ctx), ctx);
    expect(response.status).toBe(200);
    const after = response.headers.get('etag');
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
    expect(await response.text()).toEndWith('// next');
  });

  /**
   * `public, max-age=3600` under a URL with no content hash: a register script that changed —
   * 22.3.2's own `registration.update()` among them — reached a returning visitor up to an hour
   * late (measured on one adopter's app). Revalidated on every load now, and a 304 when unchanged.
   */
  test('the register script is revalidated on every load, never cached for an hour', async () => {
    const route = routes[1];
    if (route === undefined) expect.unreachable('the register route was not mounted');
    const call = async (headers: Record<string, string> = {}): Promise<Response> => {
      const url = new URL(`http://dev.test${SW_REGISTER_PATH}`);
      const config = defineHttpConfig({ rateLimit: { scope: 'process' } });
      const ctx = requestContext({ url, method: 'GET', role: 'web', config });
      return route.handler(new UltimateRequest(new Request(url, { headers }), ctx), ctx);
    };

    const first = await call();
    expect(first.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(await first.text()).toContain('navigator.serviceWorker');
    const etag = first.headers.get('etag');
    if (etag === null) return expect.unreachable('a revalidated script carries no ETag');

    const again = await call({ 'if-none-match': etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
  });
});
