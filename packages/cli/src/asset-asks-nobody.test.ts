// A built file is the same for everybody. Through the real pipeline: a signed-in person's script is
// served while the session store and the shared rate-limit store both fail, it costs neither of
// them a statement, a flood of it still meets 429, and its route never learns who is asking.
// Until 33.3.0 each script of a signed-in page read the session and wrote a row, so a database that
// blinked answered 500 for one of them and its island stayed dead.

import { afterEach, describe, expect, test } from 'bun:test';
import { type Actor, frozenClock, UltimateError, userActor } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';
import {
  type Authenticator,
  DEFAULT_RATE_LIMIT,
  defineHttpConfig,
  httpServer,
  type RateLimitStore,
  type Route,
  textResponse,
} from '@ultimat3/http';
import { installRateLimitStore } from '@ultimat3/http/adapter';
import { ASSET_RATE_LIMIT_BUCKET, assetRouteMeta } from './asset-route-meta';
import { ISLAND_BASE_PATH, type IslandChunk, islandBundle } from './island-bundle';
import { islandRoutes } from './island-routes';

const releases: (() => void)[] = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
});

const SCRIPT = 'export const mount = () => () => {};';
const SCRIPT_PATH = `${ISLAND_BASE_PATH}/palette-1a2b3c4d.js`;
const ISLAND: IslandChunk = {
  file: 'apps/web/app/home/palette.island.tsx',
  moduleId: 'palette',
  url: SCRIPT_PATH,
  code: SCRIPT,
  bytes: SCRIPT.length,
  imports: [],
};

const gone = (): never => {
  throw new UltimateError({
    code: 'X_DB_STATEMENT_FAILED',
    cause: 'the database refused a statement of the store',
    fix: 'x db status',
  });
};

/** One server over an island bundle and two probes, with how often its two stores were asked. */
function serving(input: { readonly authenticate: Authenticator; readonly store?: () => never }) {
  const asked = { sessions: 0, counts: 0 };
  const decision = { allowed: true, limit: 9, remaining: 9, retryAfterSeconds: 0, resetSeconds: 0 };
  const store: RateLimitStore = {
    scope: 'shared',
    take: async () => {
      asked.counts += 1;
      return input.store?.() ?? { ...decision, resetAtMs: 0 };
    },
    peek: async () => ({ remaining: 9, retryAfterSeconds: 0 }),
    reset: async () => undefined,
  };
  releases.push(installRateLimitStore(store));
  const caller = (path: string, meta: Route['meta']): Route => ({
    method: 'GET',
    path,
    meta,
    handler: (_request, ctx) => textResponse(ctx.actor.id),
  });
  const bundle = islandBundle([ISLAND]);
  const server = httpServer({
    routes: [
      ...islandRoutes(() => bundle),
      caller('/as-asset', assetRouteMeta({ name: 'assets.probe', auth: 'public' })),
      caller('/as-page', { name: 'page', auth: 'public' }),
    ],
    role: 'web',
    config: defineHttpConfig({ rateLimit: { scope: 'shared' } }),
    hooks: {
      authenticate: (request, ctx) => {
        asked.sessions += 1;
        return input.authenticate(request, ctx);
      },
    },
  });
  const get = (path: string): Promise<Response> =>
    server.fetch(new Request(`http://app.test${path}`, { headers: { cookie: 'session=ada' } }));
  return { asked, get };
}

const ada = (): Actor => userActor({ id: 'ada', roles: [], scopes: [], permissions: [] });

describe('unit · a built file asks nobody who they are', () => {
  test('the session store fails: a script is served, a page of the same person is not', async () => {
    const { get } = serving({ authenticate: gone });
    const script = await get(SCRIPT_PATH);
    expect([script.status, await script.text()]).toEqual([200, SCRIPT]);
    expect((await get('/as-page')).status).toBe(500);
  });

  test('the shared rate-limit store fails: a script is served, a page is not', async () => {
    const { get } = serving({ authenticate: ada, store: gone });
    expect((await get(SCRIPT_PATH)).status).toBe(200);
    expect((await get('/as-page')).status).toBe(500);
  });

  test('a script costs no read of the session and no write of the count, a page one of each', async () => {
    const { asked, get } = serving({ authenticate: ada });
    await get(SCRIPT_PATH);
    expect(asked).toEqual({ sessions: 0, counts: 0 });
    await get('/as-page');
    expect(asked).toEqual({ sessions: 1, counts: 1 });
  });

  test('its route never learns who asks, so it can serve nobody what is theirs', async () => {
    const { get } = serving({ authenticate: ada });
    expect(await (await get('/as-page')).text()).toBe('ada');
    expect(await (await get('/as-asset')).text()).not.toBe('ada');
  });

  test('a flood of one script from one address is refused past the bucket, with no write', async () => {
    releases.push(installClock(frozenClock(1_000_000)));
    const { asked, get } = serving({ authenticate: ada });
    const { capacity } = DEFAULT_RATE_LIMIT.buckets[ASSET_RATE_LIMIT_BUCKET] ?? { capacity: 0 };
    const seen = new Map<number, number>();
    for (let i = 0; i < capacity + 5; i += 1) {
      const { status } = await get(SCRIPT_PATH);
      seen.set(status, (seen.get(status) ?? 0) + 1);
    }
    expect([...seen]).toEqual([
      [200, capacity],
      [429, 5],
    ]);
    expect(asked).toEqual({ sessions: 0, counts: 0 });
  });
});
