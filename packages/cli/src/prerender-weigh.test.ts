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
import {
  clearRoutes,
  defineRoute,
  island,
  registerRoute,
  routeFor,
  withStatus,
} from '@ultimat3/render';
import { appManifest } from './app-manifest';
import { checkBudgets, declaredFileOf, readBuildStats } from './budgets';
import { unweighedBudgetWarnings } from './budgets-unmeasured';
import { buildIslands, islandBundle } from './island-bundle';
import { prerenderSite } from './prerender';
import { weighRoute } from './prerender-weigh';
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

const BELL = 'apps/web/shared/bell.island.tsx';
const formPage = (name: string): string => `apps/web/app/${name}/page.tsx`;
const solidIsland = (label: string): string => `
import { createMemo, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement): () => void {
  const [count, setCount] = createSignal(0);
  const text = createMemo(() => '${label}' + String(count()));
  return render(() => <button onClick={() => setCount((n) => n + 1)}>{text()}</button>, el);
}
`;

/** The bell alone on about, beside a second Solid group on feed: two served forms of one file. */
async function routeForms() {
  await Bun.write(join(root, BELL), solidIsland('bell'));
  await Bun.write(
    join(root, 'apps/web/shared/frame.tsx'),
    `import { island } from '@ultimat3/render';\nconst Bell = island({ src: '~/${BELL}' });\nexport const Frame = (p: { children: unknown }) => <div><Bell />{p.children}</div>;\n`,
  );
  await Bun.write(join(root, 'apps/web/app/feed/feed.island.tsx'), solidIsland('feed'));
  for (const name of ['about', 'feed']) {
    await Bun.write(
      join(root, formPage(name)),
      `import { island } from '@ultimat3/render';\nimport { Frame } from '../../shared/frame';\n${name === 'feed' ? "const Own = island({ src: './feed.island.tsx' });\n" : ''}export const Page = () => <Frame>${name === 'feed' ? '<Own />' : 'about'}</Frame>;\n`,
    );
  }
  const bundle = await buildIslands(root, { reuse: false });
  const about = bundle.resolverFor(formPage('about'))(`~/${BELL}`);
  const feed = bundle.resolverFor(formPage('feed'))(`~/${BELL}`);
  expect(feed).not.toBe(about);
  expect(bundle.chunkAt(about)?.file).toBe(BELL);
  expect(bundle.chunkAt(feed)?.routes).toContain(formPage('feed'));
  const register = (budgets: Readonly<Record<string, string>>, omit = false) => {
    clearRoutes();
    for (const name of ['about', 'feed']) {
      const Bell = island({ src: `~/${BELL}` });
      const Own = island({ src: './feed.island.tsx' });
      registerRoute({
        file: formPage(name),
        config: {
          ...defineRoute({
            render: 'ssr',
            hydrate: 'idle',
            offline: 'runtime',
            budget: { js: budgets[name] ?? '1mb' },
            meta: () => ({ title: name, description: name }),
          }),
          islands: [
            { moduleId: 'bell', src: `~/${BELL}`, propKeys: [], tag: 'div' },
            ...(name === 'feed'
              ? [{ moduleId: 'feed', src: './feed.island.tsx', propKeys: [], tag: 'div' as const }]
              : []),
          ],
        },
        component: () => [
          ...(omit && name === 'feed' ? [] : [Bell({ children: 'bell' })]),
          ...(name === 'feed' ? [Own({ children: 'feed' })] : []),
        ],
      });
    }
  };
  return { register };
}

describe('x build --target static · a page weighed in another state than the one it serves', () => {
  test('each route weighs the shared island form its document serves', async () => {
    const { register } = await routeForms();
    register({});
    await weigh();
    const baseline = (await readBuildStats(root))?.routes ?? [];
    expect(baseline.map((row) => row.path).sort()).toEqual(['/about', '/feed']);
    const budgets = Object.fromEntries(
      baseline.map((row) => [row.path.slice(1), `${row.jsBytes}b`]),
    );
    register(budgets);
    const { findings, warnings } = await weigh();
    expect((await readBuildStats(root))?.routes).toEqual(baseline);
    expect({ findings, warnings }).toEqual({ findings: [], warnings: [] });
  });

  test('a genuinely omitted route-specific form still leaves its budget unproven', async () => {
    const { register } = await routeForms();
    register({});
    await weigh();
    const baseline = (await readBuildStats(root))?.routes ?? [];
    const feed = baseline.find((row) => row.path === '/feed') ?? expect.unreachable('no feed row');
    // Leave enough for the own island, but not for the bell the document omitted.
    register({ feed: `${feed.jsBytes - 1}b` }, true);
    const { findings, warnings } = await weigh();
    expect(findings).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/feed was weighed at /feed without');
    expect(warnings[0]).toContain(BELL);
  });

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

/** `/posts/:id` weighed at `pages` in order: what its load answers there, its bytes, its island. */
async function weighPages(
  budget: string,
  pages: Readonly<Record<string, { status: number; jsBytes: number; shows: boolean }>>,
) {
  await post({ js: budget }, withRow);
  const entry = routeFor('/posts/:id') ?? expect.unreachable('no route');
  const file = PAGE.replace('page.tsx', 'editor.island.tsx');
  const editor = { file, moduleId: 'editor', url: '/islands/editor.js', code: '', bytes: 9000 };
  const islands = islandBundle([{ ...editor, imports: [] }]);
  const { unmeasured } = await weighRoute({
    entry: {
      ...entry,
      config: {
        ...entry.config,
        islands: [{ moduleId: 'editor', src: './editor.island.tsx', propKeys: [], tag: 'div' }],
        load: async ({ params }) => withStatus(pages[params['id'] ?? '']?.status ?? 200, params),
      },
    },
    paths: Object.keys(pages).map((id) => ({ path: `/posts/${id}`, params: { id } })),
    islands,
    render: async (asked, { params }) => {
      await asked.config.load?.({ params } as never);
      const page = pages[params['id'] ?? ''];
      return `${page?.jsBytes}${page?.shows ? `<i data-x-entry="${editor.url}"></i>` : ''}`;
    },
    measure: async (html) => ({
      jsBytes: Number.parseInt(html, 10) + (html.includes(editor.url) ? editor.bytes : 0),
      frameworkBytes: 0,
      inlineBytes: 0,
      entries: [],
      scriptRequests: 0,
      styleRequests: 0,
    }),
  });
  return unmeasured.map((one) => one.reason);
}

describe('unit · a route weighed at several paths', () => {
  const [found, missing] = [
    { status: 200, jsBytes: 10, shows: true },
    { status: 404, jsBytes: 20, shows: false },
  ];

  test('one that answered, with its island, is the page: nothing is said of the other', async () => {
    expect(await weighPages('2kb', { p1: found, nope: missing })).toEqual([]);
    clearRoutes();
    expect(await weighPages('2kb', { nope: missing, p1: found })).toEqual([]);
  });

  test('an island one page shows is not missing from the heavier one that does not', async () => {
    const plain = { status: 200, jsBytes: 9500, shows: false };
    const [reason] = await weighPages('12kb', { p2: plain });
    expect(reason).toContain('without ./editor.island.tsx');
    for (const pages of [
      { p1: found, p2: plain },
      { p2: plain, p1: found },
    ]) {
      clearRoutes();
      expect(await weighPages('12kb', pages)).toEqual([]);
    }
  });

  test('when none answered, the heaviest is named, with the answer of its own load', async () => {
    const [light, heavy] = [
      { status: 500, jsBytes: 10, shows: false },
      { status: 404, jsBytes: 3000, shows: false },
    ];
    for (const pages of [
      { p1: light, p2: heavy },
      { p2: heavy, p1: light },
    ]) {
      clearRoutes();
      const [reason] = await weighPages('60kb', pages);
      expect(reason).toContain('was weighed at /posts/p2, where its load answered 404: 2.9kb');
    }
  });
});
