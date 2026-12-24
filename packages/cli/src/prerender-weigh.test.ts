// A weighing that did not show the page a visitor opens (#1870): `load` answered its not-found
// state, or an island the page declares was not in the document. The row stays (a green app stays
// green), and the build and the gate both say the weight is not that page's, with the edit.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, only a per-file delete.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import type { RouteConfig } from '@ultimat3/render';
import { clearRoutes, defineRoute, island, registerRoute, withStatus } from '@ultimat3/render';
import { appManifest } from './app-manifest';
import { checkBudgets, declaredFileOf, readBuildStats } from './budgets';
import { unweighedBudgetWarnings } from './budgets-unmeasured';
import { prerenderSite } from './prerender';
import { processRoot } from './process-root-fixture';
import { readStaticReport } from './static-report';

const BASE = processRoot(join(import.meta.dir, '..', '.prerender-weigh-fixture'));
let root = '';

beforeEach(async () => {
  clearRoutes();
  await mkdir(BASE, { recursive: true });
  root = await mkdtemp(join(BASE, 'build-'));
  await Bun.write(join(root, 'package.json'), JSON.stringify({ name: 'weigh', version: '1.0.0' }));
});

afterEach(async () => {
  clearRoutes();
  await rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(BASE, { recursive: true, force: true });
});

const PAGE = 'apps/web/app/posts/[id]/page.tsx';
const EDITOR = `const WORDS = ${JSON.stringify('x'.repeat(3000))};\nexport function mount(el: HTMLElement): void {\n  el.textContent = WORDS;\n}\n`;

type Post = { readonly title: string | undefined; readonly url: string };

/** `/posts/:id`: one stored post, `p1`, and an editor island the page shows when `shows` says so. */
async function post(
  budget: RouteConfig['budget'],
  shows: (post: Post, url: URL) => boolean,
  answer: (post: Post) => Post = (one) => (one.title === undefined ? withStatus(404, one) : one),
): Promise<void> {
  await Bun.write(join(root, PAGE.replace('page.tsx', 'editor.island.tsx')), EDITOR);
  const Editor = island({ src: './editor.island.tsx' });
  registerRoute({
    file: PAGE,
    config: defineRoute({
      render: 'ssr',
      hydrate: 'idle',
      offline: 'runtime',
      budget,
      load: ({ params, url }) =>
        answer({ title: params['id'] === 'p1' ? 'Hello' : undefined, url }),
      meta: () => ({ title: 'Post', description: 'one post' }),
    }),
    component: (props): unknown => {
      const { data } = props as { readonly data: Post };
      return shows(data, new URL(data.url)) ? Editor({ children: '…' }) : 'nothing here';
    },
  });
}

/** What a build leaves for the gate, and what the `budgets` step then says of it. */
async function weigh() {
  await prerenderSite({ root, out: join(root, 'static'), origin: 'https://example.test' });
  const stats = await readBuildStats(root);
  const unmeasured = (await readStaticReport(root))?.unmeasured ?? [];
  const { manifest } = await appManifest(root);
  return {
    jsBytes: stats?.routes.find((row) => row.path === '/posts/:id')?.jsBytes,
    findings: checkBudgets(manifest, stats, unmeasured),
    warnings: unweighedBudgetWarnings(unmeasured, manifest.routes, declaredFileOf),
  };
}

const withRow = (one: Post): boolean => one.title !== undefined;

describe('x build --target static · a page weighed in another state than the one it serves', () => {
  test('a load that answered 404 is weighed, and said to be the not-found page', async () => {
    await post({ js: '60kb', params: { id: 'nope' } }, withRow);
    const { jsBytes, findings, warnings } = await weigh();
    expect(jsBytes).toBe(0);
    expect(findings).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`X_BUDGET_UNMEASURED ${PAGE}: /posts/:id was weighed at `);
    expect(warnings[0]).toContain('/posts/nope, where its load answered 404');
    expect(warnings[0]).toContain("params: { id: '<a real id>' }");
  });

  // The row a query layer refuses to be without: nothing rendered, so the budget is unmeasured, and
  // "read the build's list" is no edit. The one that weighs the page is.
  test('a load that threw X_NOT_FOUND is a finding whose fix is a row the build can find', async () => {
    await post({ js: '60kb', params: { id: 'nope' } }, withRow, (one) => {
      if (one.title !== undefined) return one;
      throw new UltimateError({ code: 'X_NOT_FOUND', cause: 'no row', fix: 'x routes --json' });
    });
    const { findings, warnings } = await weigh();
    expect(warnings).toEqual([]);
    expect(findings.map((finding) => finding.code)).toEqual(['X_BUDGET_UNMEASURED']);
    expect(findings[0]?.cause).toContain('X_NOT_FOUND: no row');
    expect(findings[0]?.fix).toStartWith("budget: { js: '60kb', params: { id: '<a real id>' } }");
  });

  test('the page with its row is weighed with its island, and nothing is said', async () => {
    await post({ js: '60kb', params: { id: 'p1' } }, withRow);
    const { jsBytes, findings, warnings } = await weigh();
    expect(jsBytes).toBeGreaterThan(3000);
    expect({ findings, warnings }).toEqual({ findings: [], warnings: [] });
  });

  // No status said it: the page answers 200 for a missing row, as many do.
  test('a declared island the render left out is named when it would break the budget', async () => {
    await post({ js: '2kb', params: { id: 'nope' } }, withRow, (one) => one);
    const { jsBytes, findings, warnings } = await weigh();
    expect(jsBytes).toBe(0);
    expect(findings).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('without ./editor.island.tsx');
    expect(warnings[0]).toMatch(/: 0b there and \d+kb with it, over its 2kb budget/);
  });

  test('one that fits the budget either way proves it, so nothing is said', async () => {
    await post({ js: '60kb', params: { id: 'nope' } }, withRow, (one) => one);
    expect((await weigh()).warnings).toEqual([]);
  });

  test('budget.query is served to the weighing: an island only ?edit= shows is weighed', async () => {
    const shows = (_post: Post, url: URL): boolean => url.searchParams.get('edit') === 'a b';
    await post({ js: '2kb', params: { id: 'p1' } }, shows);
    expect((await weigh()).warnings[0]).toContain('without ./editor.island.tsx');

    clearRoutes();
    await post({ js: '2kb', params: { id: 'p1' }, query: { edit: 'a b' } }, shows);
    const { jsBytes, findings, warnings } = await weigh();
    expect(jsBytes).toBeGreaterThan(3000);
    expect(findings.map((finding) => finding.code)).toEqual(['X_BUDGET_EXCEEDED']);
    expect(warnings).toEqual([]);
  });
});
