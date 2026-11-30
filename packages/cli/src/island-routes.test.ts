// The other half of the same seam: what `x dev` and the container serve. Driven through
// `@ultimat3/http`'s real pipeline against a real bundle, because the claim being tested is that
// the URL the document carries is a URL this process answers — a stub on either side proves nothing.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { clearRoutes, defineRoute, island, registerRoute } from '@ultimat3/render';
import { fixProblem } from './error-contract';
import type { IslandBundle } from './island-bundle';
import { buildIslands } from './island-bundle';
import { islandRoutes } from './island-routes';
import { processRoot } from './process-root-fixture';
import { appRoutes } from './runtime-render';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-routes-fixture'));
/** `islands: { sharedChunks: true }`, asked of the build directly rather than through a config file. */
const SHARED = { sharedChunks: true } as const;
const BUILD_ID = 'islands-under-test';

const COUNTER = 'export function mount(el: HTMLElement): void { el.textContent = "hydrated"; }\n';

const Counter = island({ src: './counter.island.tsx' });

const config = defineRoute({
  render: 'ssr',
  hydrate: 'interaction',
  offline: 'network-only',
  budget: { js: '20kb' },
  meta: () => ({ title: 'Counter', description: 'one island' }),
});

const serve = (bundle: IslandBundle): ReturnType<typeof httpServer> =>
  httpServer({
    routes: [
      ...islandRoutes(() => bundle),
      ...appRoutes({
        buildId: BUILD_ID,
        resolveIsland: (file: string) => bundle.resolverFor(file),
      }),
    ],
    role: 'web',
    config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
  });

beforeEach(async () => {
  clearRoutes();
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(join(ROOT, 'apps/web/site/counter.island.tsx'), COUNTER);
});

afterEach(async () => {
  clearRoutes();
  await rm(ROOT, { recursive: true, force: true });
});

/** A shared frame's island, declared once from the app root: no page declares it. */
const Palette = island({ src: '~/apps/web/shared/palette.island.tsx' });
const frame = (page: string) => () => [Palette({ children: 'palette' }), page];

describe('a shared frame declares one island for every page', () => {
  test('two routes in two directories carry the same chunk, and this process serves it', async () => {
    await Bun.write(join(ROOT, 'apps/web/shared/palette.island.tsx'), COUNTER);
    for (const [file, title] of [
      ['apps/web/site/page.tsx', 'Home'],
      ['apps/web/app/runs/new/page.tsx', 'New run'],
    ] as const) {
      registerRoute({
        file,
        config: defineRoute({
          ...config,
          hydrate: 'idle',
          meta: () => ({ title, description: title }),
        }),
        component: frame(title),
      });
    }
    const server = serve(await buildIslands(ROOT));
    const entries: string[] = [];
    for (const path of ['/', '/runs/new']) {
      const html = await (await server.fetch(new Request(`http://dev.test${path}`))).text();
      entries.push(/data-x-entry="(?<url>[^"]+)"/.exec(html)?.groups?.['url'] ?? '');
      expect(html).toContain('data-x-hydrate="idle"');
    }
    expect(entries[0]).toMatch(/^\/islands\/palette-[0-9a-f]{8}\.js$/);
    expect(entries[1]).toBe(entries[0]);
    expect((await server.fetch(new Request(`http://dev.test${entries[0]}`))).status).toBe(200);
  });
});

describe('islands over HTTP', () => {
  test('the document names a chunk this process answers, with the runtime that boots it', async () => {
    registerRoute({
      file: 'apps/web/site/page.tsx',
      config,
      component: () => Counter({ children: 'inert' }),
    });
    const server = serve(await buildIslands(ROOT));

    const page = await server.fetch(new Request('http://dev.test/'));
    const html = await page.text();
    const url = /data-x-entry="(?<url>[^"]+)"/.exec(html)?.groups?.['url'] ?? '';
    expect(url).toMatch(/^\/islands\/counter-[0-9a-f]{8}\.js$/);
    // `interaction` earns the replay listener; without it the first click on a cold island is lost.
    expect(html).toContain('data-x-hydrate="interaction"');
    expect(html).toContain('addEventListener');

    const chunk = await server.fetch(new Request(`http://dev.test${url}`));
    expect(chunk.status).toBe(200);
    expect(chunk.headers.get('content-type')).toContain('javascript');
    // Content-addressed, so the bytes behind the URL can never change.
    expect(chunk.headers.get('cache-control')).toContain('immutable');
    const code = await chunk.clone().arrayBuffer();
    expect(chunk.headers.get('content-length')).toBe(String(code.byteLength));
    expect(await chunk.text()).toContain('hydrated');
  });

  test('a URL from an older build is refused with a cause and a command, not a bare 404', async () => {
    registerRoute({ file: 'apps/web/site/page.tsx', config, component: () => 'no island' });
    const response = await serve(await buildIslands(ROOT)).fetch(
      new Request('http://dev.test/islands/counter-deadbeef.js'),
    );

    expect(response.status).toBe(404);
    // A content-hashed URL that misses is never cacheable: a CDN holding this 404 for a minute
    // pinned the miss after the file appeared (it was `public, s-maxage=60, …` on one adopter).
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = (await response.json()) as { error?: { code?: string; fix?: string } };
    expect(body.error?.code).toBe('X_ROUTE_NOT_FOUND');
    const fix = body.error?.fix ?? '';
    // NOT `x build --target static`, which is what this said and what this test used to accept.
    // This route is mounted in exactly two places — `cmd-dev.ts` and `serve.ts` — and NEITHER
    // reads `.x/static`: `x dev` rebuilds the chunks on the watcher tick and the container built
    // them at boot, so running that command changes nothing for either process and the reader is
    // left where they started. `dev-lock.ts`'s shape instead: the concrete act, no citation.
    expect(fix).not.toContain('x build');
    expect(fix).toMatch(/reload/i);
    // Still a fix the contract accepts — an instruction with no command is legal, advice is not.
    expect(fixProblem(fix)).toBeUndefined();
  });

  test('a shared chunk an entry imports is served beside it, under the same immutable rule', async () => {
    await Bun.write(
      join(ROOT, 'apps/web/shared/helper.ts'),
      'export const help = (): string => "shared";\n',
    );
    const using =
      'import { help } from "../shared/helper";\nexport function mount(el: HTMLElement): void { el.textContent = help(); }\n';
    await Bun.write(join(ROOT, 'apps/web/site/a.island.tsx'), using);
    await Bun.write(join(ROOT, 'apps/web/site/b.island.tsx'), using);
    registerRoute({ file: 'apps/web/site/page.tsx', config, component: () => 'no island' });
    const bundle = await buildIslands(ROOT, SHARED);
    const [shared] = bundle.shared;
    if (shared === undefined)
      expect.unreachable('two islands importing one module built no shared chunk');

    const response = await serve(bundle).fetch(new Request(`http://dev.test${shared.url}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('javascript');
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(await response.text()).toBe(shared.code);
  });

  test('a page with no island serves no runtime at all — the 0kb baseline is the default', async () => {
    registerRoute({ file: 'apps/web/site/page.tsx', config, component: () => 'plain' });
    const html = await (
      await serve(await buildIslands(ROOT)).fetch(new Request('http://dev.test/'))
    ).text();

    expect(html).toContain('plain');
    expect(html).not.toContain('<script');
  });
});
