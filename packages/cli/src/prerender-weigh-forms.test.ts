// A route weighed with the form of an island it is SERVED (#1974). An island two routes render may
// have two built forms (`island-route-share.ts`): the self-contained one, and one that loads the
// Solid its route shares. Weighed by the first form in the table, a page showing the other was told
// its island was missing. Real builds: which route gets which form is the bundler's bytes to say.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, only a per-file delete.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { clearRoutes } from '@ultimat3/render';
import { readBuildStats } from './budgets';
import { buildIslands } from './island-bundle';
import { prerenderSite } from './prerender';
import { processRoot } from './process-root-fixture';
import { readStaticReport } from './static-report';

const BASE = processRoot(join(import.meta.dir, '..', '.prerender-weigh-forms-fixture'));
/** Relative, as a page names it: a `~/` island is its frame's, never one the route declares. */
const BELL = '../../shared/bell.island.tsx';
const OWN = './feed.island.tsx';
const pageOf = (name: string): string => `apps/web/app/${name}/page.tsx`;
let root = '';

const solidIsland = (label: string): string => `
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  const [count, setCount] = createSignal(0);
  return render(() => <button onClick={() => setCount((n) => n + 1)}>{'${label}' + count()}</button>, el);
}
`;

beforeEach(async () => {
  clearRoutes();
  await mkdir(BASE, { recursive: true });
  root = await mkdtemp(join(BASE, 'build-'));
  await Bun.write(join(root, 'package.json'), JSON.stringify({ name: 'forms', version: '1.0.0' }));
  await Bun.write(join(root, 'apps/web/shared/bell.island.tsx'), solidIsland('bell'));
  await Bun.write(join(root, 'apps/web/app/feed/feed.island.tsx'), solidIsland('feed'));
});

afterEach(async () => {
  clearRoutes();
  await rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(BASE, { recursive: true, force: true });
});

/** A page declaring `srcs` and rendering `shows` of them: the module the build itself loads. */
async function page(name: string, srcs: readonly string[], js: string, shows = srcs) {
  const lines = srcs.map((src, at) => `const I${at} = island({ src: '${src}' });`);
  const rendered = srcs.flatMap((src, at) =>
    shows.includes(src) ? [`I${at}({ children: '' })`] : [],
  );
  await Bun.write(
    join(root, pageOf(name)),
    `import { defineRoute, island } from '@ultimat3/render';
${lines.join('\n')}
export const config = defineRoute({
  render: 'ssr', hydrate: 'idle', offline: 'runtime', budget: { js: '${js}' },
  meta: () => ({ title: '${name}', description: '${name}' }),
});
export const Page = () => [${rendered.join(', ')}];
`,
  );
}

/** What the build says of each route it weighed: its bytes, and why it was not the page's weight. */
async function weigh() {
  await prerenderSite({ root, out: join(root, 'static'), origin: 'https://example.test' });
  const reasons = (await readStaticReport(root))?.unmeasured ?? [];
  return {
    bytes: new Map((await readBuildStats(root))?.routes.map((row) => [row.path, row.jsBytes])),
    reasons: reasons.map((one) => `${one.path}: ${one.reason}`),
    codes: reasons.map((one) => one.code),
  };
}

describe('two routes sharing an island in two forms', () => {
  test('neither is told the island it shows is missing', async () => {
    // Between one Solid and two: `/feed` with a second, self-contained bell would be over it.
    await page('feed', [BELL, OWN], '60kb');
    await page('about', [BELL], '60kb');
    const { bytes, reasons } = await weigh();
    // The premise: the build did give the two routes different files for the one island.
    const forms = await buildIslands(root);
    const formOf = (name: string): string => forms.resolverFor(pageOf(name))(BELL);
    expect(formOf('feed')).not.toBe(formOf('about'));
    expect([...bytes.keys()].sort()).toEqual(['/about', '/feed']);
    expect(bytes.get('/feed')).toBeGreaterThan(30_000);
    expect(bytes.get('/about')).toBeGreaterThan(30_000);
    expect(reasons).toEqual([]);
  }, 60_000);

  test('one the render left out is still named, at the bytes of the form it would load', async () => {
    await page('feed', [BELL, OWN], '20kb', []);
    await page('about', [BELL], '60kb');
    const { reasons } = await weigh();
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toStartWith(`/feed: /feed was weighed at /feed without ${BELL}, ${OWN},`);
    // One Solid between the two of them, never the copy each self-contained form carries.
    const whole = Number(/and (\d+(?:\.\d+)?)kb with it/.exec(reasons[0] ?? '')?.[1]);
    expect(whole).toBeGreaterThan(30);
    expect(whole).toBeLessThan(50);
  }, 60_000);
});

const GONE = './never-written.island.tsx';

test('an island no build has is not a weight where the page leaves it out', async () => {
  await page('about', [BELL, GONE], '60kb', [BELL]);
  const { bytes, reasons } = await weigh();
  expect(bytes.get('/about')).toBeGreaterThan(30_000);
  expect(reasons).toEqual([]);
}, 60_000);

test('an island no build has is refused by name by the render that shows it', async () => {
  await page('about', [BELL, GONE], '60kb');
  const { bytes, reasons, codes } = await weigh();
  expect(codes).toEqual(['X_ISLAND_INVALID']);
  expect(reasons[0]).toContain('never-written.island.tsx');
  expect(bytes.has('/about')).toBe(false);
}, 60_000);
