// A route that subscribes to live rows and boots no module to receive them. The 500 half of #271
// is `@ultimat3/realtime`'s (a server render now gets its own client and renders `loading`); this
// is the other half — the page that renders `loading` FOREVER, with `x verify` green.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no path joiner and no recursive remove — the rule `cmd-db.test.ts` records.
import { rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); a fixture lives outside the checkout, where a parallel worker
// globbing the tree cannot meet it half-deleted.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import * as realtime from '@ultimat3/realtime';
import { clearRoutes, defineRoute, island, registerRoute, routeEntries } from '@ultimat3/render';
import { LIVE_HOOKS, liveHooksIn, liveRouteGaps, liveRouteReport } from './live-routes';

const ROOT = join(tmpdir(), `x-live-routes-${process.pid}`);
const PAGE = 'apps/web/app/feed/page.tsx';

const write = (file: string, source: string): Promise<number> =>
  Bun.write(join(ROOT, file), source);

const streamRoute = () =>
  defineRoute({
    render: 'stream',
    hydrate: 'idle',
    offline: 'runtime',
    budget: { js: '60kb' },
    meta: () => ({ title: 'Feed', description: 'the org feed' }),
  });

beforeEach(async () => {
  clearRoutes();
  await rm(ROOT, { recursive: true, force: true });
});
afterEach(async () => {
  clearRoutes();
  await rm(ROOT, { recursive: true, force: true });
});

describe('which imports count as reading live rows', () => {
  test('every hook that needs a client, and nothing else', () => {
    expect(liveHooksIn("import { useQuery } from '@ultimat3/realtime';")).toEqual(['useQuery']);
    expect(liveHooksIn("import { useRecord, useConnection } from '@ultimat3/realtime';")).toEqual([
      'useConnection',
      'useRecord',
    ]);
    // Not a hook: the install the island bundle writes for the author boots nothing by itself.
    expect(liveHooksIn("import { installRealtime } from '@ultimat3/realtime';")).toEqual([]);
    // A type is erased before a browser ever sees it, so it boots nothing and needs nothing.
    expect(liveHooksIn("import type { LiveHandle } from '@ultimat3/realtime';")).toEqual([]);
    expect(liveHooksIn("import { type LiveHandle } from '@ultimat3/realtime';")).toEqual([]);
    // Another package's `useQuery` is another package's problem.
    expect(liveHooksIn("import { useQuery } from '@postly/ui';")).toEqual([]);
  });

  test('asking whether there IS a socket is itself a browser-only read, never an exemption', () => {
    // A guard on the SERVER always answers false: the module renders nothing, forever, and a
    // banner guarded this way shipped in a layout no island imported (plan 101, ledger).
    const guarded =
      "import { hasPageSocket, useConnection } from '@ultimat3/realtime';\n" +
      'export const Banner = () => (hasPageSocket() ? useConnection() : null);';
    expect(liveHooksIn(guarded)).toEqual(['hasPageSocket', 'useConnection']);
  });

  // Read from the package, never typed here: five hooks were on neither list until 33.3.0, and a
  // misspelt entry is a warning that never comes.
  test('every hook the realtime package exports is one of them', () => {
    const hooks = Object.keys(realtime).filter((name) => name.startsWith('use'));
    expect(hooks).toContain('useRefusedWrites');
    for (const hook of hooks) {
      expect(liveHooksIn(`import { ${hook} } from '@ultimat3/realtime';`)).toEqual([hook]);
    }
    for (const hook of LIVE_HOOKS) expect(hooks).toContain(hook);
  });
});

describe('a route that can never receive a row', () => {
  test('is refused when the hook is in the page itself', async () => {
    await write(PAGE, "import { useConnection } from '@ultimat3/realtime';\nexport const x = 1;");
    registerRoute({ file: PAGE, config: streamRoute() });

    const gaps = await liveRouteGaps(ROOT, routeEntries());
    expect(gaps.map((gap) => gap.route)).toEqual(['/feed']);
    expect(gaps[0]?.hook).toBe('useConnection');
    expect(gaps[0]?.at).toBe(PAGE);

    const { findings } = await liveRouteReport(ROOT);
    expect(findings[0]?.code).toBe('X_LIVE_ROUTE_NO_ISLAND');
    expect(findings[0]?.fix).toContain('x g island feed --at apps/web/app/feed');
  });

  // Green on 33.2.0, so a warning until the next major; a hook refused before stays refused beside one.
  test('a hook the list lacked until 33.3.0 is a warning, and never hides one that is refused', async () => {
    const page = (hooks: string): string =>
      `import { ${hooks} } from '@ultimat3/realtime';\nexport const x = 1;`;
    for (const hook of [
      'useRecords',
      'useRecordChanges',
      'usePresence',
      'useOutbox',
      'useRefusedWrites',
    ]) {
      clearRoutes();
      await write(PAGE, page(hook));
      registerRoute({ file: PAGE, config: streamRoute() });
      const { findings, warnings } = await liveRouteReport(ROOT);
      expect(findings).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.code).toBe('X_LIVE_ROUTE_NO_ISLAND');
      expect(warnings[0]?.cause).toStartWith(`/feed reads ${hook}() in ${PAGE}, `);
    }
    await write(PAGE, page('useOutbox, useQuery'));
    const both = await liveRouteReport(ROOT);
    expect(both.findings.map((one) => one.cause)).toEqual([
      expect.stringContaining('reads useQuery()'),
    ]);
    expect(both.warnings).toEqual([]);
  });

  test('is refused when the hook is a module the page imports', async () => {
    // `examples/dummy`'s exact shape: the page imports its own hook module, which is where
    // `useQuery` is called — one hop, and the reason this walks the graph at all.
    await write(PAGE, "import { useLiveFeed } from './hooks';\nexport const x = useLiveFeed;");
    await write(
      'apps/web/app/feed/hooks.ts',
      "import { useQuery } from '@ultimat3/realtime';\nexport const useLiveFeed = useQuery;",
    );
    registerRoute({ file: PAGE, config: streamRoute() });

    const gaps = await liveRouteGaps(ROOT, routeEntries());
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.at).toBe('apps/web/app/feed/hooks.ts');
    expect(gaps[0]?.hook).toBe('useQuery');
  });

  test('is refused when it declares an island and never boots it', async () => {
    await write(PAGE, "import { useQuery } from '@ultimat3/realtime';\nexport const x = useQuery;");
    island({ src: './feed.island.tsx' });
    registerRoute({
      file: PAGE,
      config: defineRoute({
        render: 'stream',
        // Declared and never woken. `X_ISLAND_NOT_HYDRATED` catches this only at RENDER, and only
        // if the island is actually rendered — so a route can hold the contradiction unrendered.
        hydrate: 'never',
        offline: 'runtime',
        meta: () => ({ title: 'Feed', description: 'the org feed' }),
      }),
    });
    expect((await liveRouteGaps(ROOT, routeEntries())).map((gap) => gap.route)).toEqual(['/feed']);
  });
});

describe('a route that can', () => {
  test('reads live rows inside the island it boots', async () => {
    await write(PAGE, 'export const x = 1;\n');
    await write(
      'apps/web/app/feed/feed.island.tsx',
      "import { useLiveFeed } from './hooks';\nexport const mount = useLiveFeed;\n",
    );
    await write(
      'apps/web/app/feed/hooks.ts',
      "import { useQuery } from '@ultimat3/realtime';\nexport const useLiveFeed = useQuery;\n",
    );
    island({ src: './feed.island.tsx' });
    registerRoute({ file: PAGE, config: streamRoute() });
    expect(await liveRouteGaps(ROOT, routeEntries())).toEqual([]);
  });

  test('a module both the page and an island import is the island’s, so it is not reported', async () => {
    await write(PAGE, "import { useLiveFeed } from './hooks';\nexport const x = useLiveFeed;\n");
    await write(
      'apps/web/app/feed/feed.island.tsx',
      "import { useLiveFeed } from './hooks';\nexport const mount = useLiveFeed;\n",
    );
    await write(
      'apps/web/app/feed/hooks.ts',
      "import { useQuery } from '@ultimat3/realtime';\nexport const useLiveFeed = useQuery;\n",
    );
    island({ src: './feed.island.tsx' });
    registerRoute({ file: PAGE, config: streamRoute() });
    expect(await liveRouteGaps(ROOT, routeEntries())).toEqual([]);
  });

  test('reads no live hook at all, however many modules it imports', async () => {
    await write(PAGE, "import { Layout } from '../layout';\nexport const x = Layout;");
    await write('apps/web/app/layout.tsx', "export const Layout = () => 'x';");
    registerRoute({ file: PAGE, config: streamRoute() });
    expect(await liveRouteGaps(ROOT, routeEntries())).toEqual([]);
  });

  test('a cycle between two of its modules terminates', async () => {
    await write(PAGE, "import { a } from './a';\nexport const x = a;");
    await write('apps/web/app/feed/a.ts', "import { b } from './b';\nexport const a = b;");
    await write('apps/web/app/feed/b.ts', "import { a } from './a';\nexport const b = a;");
    registerRoute({ file: PAGE, config: streamRoute() });
    expect(await liveRouteGaps(ROOT, routeEntries())).toEqual([]);
  });
});

describe('a module that never runs in a browser', () => {
  // `examples/dummy`'s UpdateBanner: a guarded `useConnection` in a layout every page imports and
  // no island does. On the server `hasPageSocket()` is false, so it rendered nothing — and the
  // island exemption this rule used to carry is how "A new version is ready." never appeared.
  test('a guarded banner in a layout no island imports is reported, even beside an island', async () => {
    await write(PAGE, "import { Banner } from '../update-banner';\nexport const x = Banner;");
    await write(
      'apps/web/app/update-banner.tsx',
      "import { hasPageSocket, useConnection } from '@ultimat3/realtime';\n" +
        'export const Banner = () => (hasPageSocket() ? useConnection() : null);',
    );
    await write('apps/web/app/feed/feed.island.tsx', 'export const mount = () => undefined;\n');
    island({ src: './feed.island.tsx' });
    registerRoute({ file: PAGE, config: streamRoute() });

    const gaps = await liveRouteGaps(ROOT, routeEntries());
    expect(gaps.map((gap) => [gap.at, gap.hook])).toEqual([
      ['apps/web/app/update-banner.tsx', 'hasPageSocket'],
    ]);
    const [finding] = (await liveRouteReport(ROOT)).findings;
    expect(finding?.fix).toContain('# moves it into an island');
  });

  test('one module reached from many routes is reported once', async () => {
    const other = 'apps/web/app/settings/page.tsx';
    const banner =
      "import { hasPageSocket } from '@ultimat3/realtime';\nexport const B = hasPageSocket;\n";
    await write('apps/web/app/update-banner.tsx', banner);
    await write(PAGE, "import { B } from '../update-banner';\nexport const x = B;");
    await write(other, "import { B } from '../update-banner';\nexport const x = B;");
    registerRoute({ file: PAGE, config: streamRoute() });
    registerRoute({ file: other, config: streamRoute() });

    expect((await liveRouteGaps(ROOT, routeEntries())).map((gap) => gap.at)).toEqual([
      'apps/web/app/update-banner.tsx',
    ]);
  });
});
