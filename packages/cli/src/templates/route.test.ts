// `x g route` is the generator an agent reaches for most, and the URL it writes is the one fact it
// cannot get wrong. These pin the two halves that were: a `[param]` segment surviving into the
// path, and the offline assertion landing in a file the `e2e` step can actually select.

import { describe, expect, test } from 'bun:test';
import { routeFiles, routeParams, routeSegment } from './route';

const pathsFor = (path: string, surface: 'site' | 'app' = 'app'): readonly string[] =>
  routeFiles(path, { surface }).map((file) => file.path);

const contentsOf = (path: string, suffix: string): string => {
  const file = routeFiles(path, { surface: 'app' }).find((entry) => entry.path.endsWith(suffix));
  if (file === undefined) return expect.unreachable(`no ${suffix} generated for ${path}`);
  return String(file.contents);
};

describe('unit · a dynamic segment stays dynamic', () => {
  // `kebab()` strips `[` and `]` with every other non-alphanumeric, so `x g route "posts/[slug]"`
  // scaffolded `apps/web/app/posts/slug/page.tsx` — a different, STATIC route — exit 0, no warning.
  test('[slug] survives the path derivation', () => {
    expect(routeSegment('[slug]')).toBe('[slug]');
    expect(routeSegment('[...rest]')).toBe('[...rest]');
    expect(routeSegment('Blog Posts')).toBe('blog-posts');
    expect(pathsFor('posts/[slug]')).toContain('apps/web/app/posts/[slug]/page.tsx');
    expect(pathsFor('blog/[slug]', 'site')).toContain('apps/web/site/blog/[slug]/page.tsx');
  });

  // The parameter name is the key `params` carries at runtime, so it is the author's to spell.
  // Kebabing it renamed `[orderId]` to `[order-id]` and then emitted `params: { order-id: … }` —
  // a test that failed typecheck, lint and unit in the app that had just been scaffolded.
  test('the parameter NAME keeps the author spelling, and only static segments are kebabed', () => {
    expect(routeSegment('[postId]')).toBe('[postId]');
    expect(routeSegment('[...restPath]')).toBe('[...restPath]');
    expect(routeParams('orgs/[orgId]/posts/[slug]')).toEqual(['orgId', 'slug']);
    expect(routeParams('pricing')).toEqual([]);
    expect(pathsFor('orders/[orderId]')).toContain('apps/web/app/orders/[orderId]/page.tsx');
  });

  test('a params key that is not an identifier is emitted quoted, never bare', () => {
    expect(contentsOf('orders/[orderId]', 'page.test.ts')).toContain(
      "  params: { orderId: 'orderId-1' },\n",
    );
    const kebabed = contentsOf('orders/[order-id]', 'page.test.ts');
    expect(kebabed).toContain("  params: { 'order-id': 'order-id-1' },\n");
    expect(kebabed).not.toMatch(/params: \{ order-id:/);
  });

  test('the generated test is handed the params the URL actually declares', () => {
    const source = contentsOf('posts/[slug]', 'page.test.ts');
    // `params: {}` with a literal `[slug]` in the URL was a context no render ever produces.
    expect(source).toContain("  url: 'https://example.test/posts/slug-1',\n");
    expect(source).toContain("  params: { slug: 'slug-1' },\n");
    const flat = contentsOf('pricing', 'page.test.ts');
    expect(flat).toContain("  url: 'https://example.test/pricing',\n  params: {},\n");
    // One object, handed to `renderRoute` whole: the page and `meta` see the same request.
    expect(flat).toContain('renderRoute(page, request)');
  });
});

describe('unit · the generated page test asserts on what the page renders', () => {
  test('every case renders the route, and none reads the config alone', () => {
    const source = contentsOf('pricing', 'page.test.ts');
    const cases = source.match(/^unitTest\(/gm) ?? [];
    expect(cases.length).toBe(3);
    // One render per case: a case that only read `config` is the test this template used to
    // write, and it left the page component — every line of it — uncovered and unasserted.
    expect(source.match(/await renderRoute\(page, request\)/g)).toHaveLength(cases.length);
    expect(source).toContain("expect(view.text).toBe(t('app.pricing.title'));");
    expect(source).toContain("expect(view.meta.description).toBe(t('app.pricing.description'));");
    expect(source).toContain('expect(view.islands).toEqual([]);');
  });

  test('the translator is the app catalog module when there is one, and bound per case', () => {
    const file = routeFiles('pricing', { surface: 'app', catalogModule: '@acme/i18n' }).find(
      (entry) => entry.path.endsWith('page.test.ts'),
    );
    const source = String(file?.contents);
    expect(source).toContain("import { useT } from '@acme/i18n';");
    expect(source.match(/^ {2}const t = useT\(\);$/gm)).toHaveLength(2);
    // With no catalog module the framework's `t` is imported, and nothing is bound in a case.
    expect(contentsOf('pricing', 'page.test.ts')).toContain("import { t } from '@ultimat3/i18n';");
    expect(contentsOf('pricing', 'page.test.ts')).not.toContain('useT');
  });
});

describe('unit · a page is kept once opened, never fetched ahead for everybody', () => {
  const written = (path: string, surface: 'site' | 'app', suffix: string): string => {
    const file = routeFiles(path, { surface }).find((entry) => entry.path.endsWith(suffix));
    return String(file?.contents);
  };

  // Copied from page to page, `precache` made one app fetch 36 documents ahead of a visitor who had
  // opened one.
  test.each([
    ['pricing', 'site'],
    ['blog/[slug]', 'site'],
    ['help/offline', 'site'],
    ['posts', 'app'],
  ] as const)('%s on %s/ is runtime, and its test pins that', (path, surface) => {
    expect(written(path, surface, 'page.tsx')).toContain("\n  offline: 'runtime',\n");
    expect(written(path, surface, 'page.test.ts')).toContain(
      "expect(page.config.offline).toBe('runtime');",
    );
  });

  test('a site/ page says beside it what precache costs', () => {
    expect(written('pricing', 'site', 'page.tsx')).toMatch(
      /\/\/ .*'precache'.*every visitor.*\n.*locale.*\n {2}offline: 'runtime',/,
    );
  });

  // What `X_PWA_NO_OFFLINE_FALLBACK` tells its reader to run: the one page nobody opens beforehand.
  test('the offline document is precached', () => {
    expect(written('/offline', 'site', 'page.tsx')).toMatch(/\/\/ .*\n {2}offline: 'precache',/);
    expect(written('offline', 'site', 'page.test.ts')).toContain(
      "expect(page.config.offline).toBe('precache');",
    );
    // Not on `app/`: a page there is rendered for someone, and is no offline document.
    expect(written('offline', 'app', 'page.tsx')).toContain("offline: 'runtime',");
  });
});

describe('unit · the offline assertion lands where the e2e step can find it', () => {
  // The gate types a test by its FILENAME. An `e2eTest` in `page.test.ts` was classified as a unit
  // test, so it could never reach the `e2e` step however it was driven.
  test('e2eTest is emitted into page.e2e.test.ts and never into page.test.ts', () => {
    expect(pathsFor('blog')).toEqual([
      'apps/web/app/blog/page.tsx',
      'apps/web/app/blog/page.module.scss',
      'apps/web/app/blog/page.test.ts',
      'apps/web/app/blog/page.e2e.test.ts',
      'packages/i18n/catalogs/en.json',
    ]);
    expect(contentsOf('blog', 'page.test.ts')).not.toContain('e2eTest');
    expect(contentsOf('blog', 'page.e2e.test.ts')).toContain('e2eTest(');
  });

  const e2eOf = (path: string, surface: 'site' | 'app', catalogModule?: string): string =>
    String(
      routeFiles(path, {
        surface,
        ...(catalogModule === undefined ? {} : { catalogModule }),
      }).find((file) => file.path.endsWith('page.e2e.test.ts'))?.contents,
    );

  // The offline document has a title of its own: "some title" was green over a page never kept.
  test('a site/ page is itself again offline, as nobody; an app/ page never is', () => {
    const site = e2eOf('pricing', 'site', '@notes/i18n');
    expect(site).toContain('  await page.reload();\n');
    // By the worker: the browser's own cache answered the reload of a page declared network-only.
    expect(site).toContain('expect(await page.evaluate(kept)).toBe(true);\n  await offline();');
    expect(site).toContain('expect(await page.evaluate(shown)).toMatchObject(own);');
    // The cookie the scaffold's own dev viewer reads.
    const [, cookie] = /cookieStore\.set\('(\w+)', 'nobody'\)/.exec(site) ?? [];
    expect(cookie).toBe('notes_dev_role');
    // An app with no `@<app>/i18n` has no such viewer to name.
    expect(e2eOf('pricing', 'site')).not.toContain('cookieStore');

    const app = e2eOf('feed', 'app', '@notes/i18n');
    // By the app's own word: under 'last-member' the page itself is the right answer.
    expect(app).toContain("import { config } from '../../../../app.config';");
    expect(app).toContain("pwa.offline.personalPages === 'last-member'");
    expect(app).toContain('const answer = keeps ? own : { route: pwa.offline.fallback };');
    expect(e2eOf('feed/[id]', 'app')).toContain(" from '../../../../../app.config';");
    expect(app).not.toContain('cookieStore');
    for (const source of [site, app]) expect(source).not.toContain('page.title()');
  });

  // The path is in the line, so a title of any length wraps some path: this one leaves it 40 columns.
  test('the test keeps its one line for a long path', () => {
    const path = 'settings/notifications/[channel]/digest';
    for (const surface of ['site', 'app'] as const) {
      const [line = ''] = /^e2eTest\(.*$/m.exec(e2eOf(path, surface)) ?? [];
      expect(line).toEndWith(' => {');
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });

  test('the offline reload waits for the service worker to take control first', () => {
    // `offline()` cuts the network for EVERY realm, the worker's included, so the reload is served
    // by the worker's cache or by nothing. Going offline before the worker controlled the page was
    // `net::ERR_INTERNET_DISCONNECTED` on a freshly scaffolded app's first `bun run check`.
    const body = contentsOf('blog', 'page.e2e.test.ts');
    const waits = body.indexOf('await page.waitForServiceWorker();');
    const goes = body.indexOf("await page.goto('/blog');");
    // Both needles pinned present on the index itself, so neither order below holds on a -1.
    expect(waits).toBeGreaterThan(-1);
    expect(goes).toBeGreaterThan(-1);
    expect(waits).toBeGreaterThan(goes);
    expect(waits).toBeLessThan(body.indexOf('await offline();'));
  });

  test('the e2e navigation uses the resolved URL, not the bracketed pattern', () => {
    expect(contentsOf('posts/[slug]', 'page.e2e.test.ts')).toContain(
      "await page.goto('/posts/slug-1');",
    );
  });
});

describe('unit · the generated page reads strings through the app, never past it', () => {
  const pageOf = (options: Parameters<typeof routeFiles>[1]): string => {
    const page = routeFiles('play', options).find((file) => file.path.endsWith('page.tsx'));
    // `GeneratedFile.contents` carries bytes for the generators that emit images; a `.tsx` is
    // text. Answering `''` for either miss would make every `not.toContain` below pass over
    // nothing, which is the assertion that cannot fail.
    if (typeof page?.contents !== 'string') return expect.unreachable('no page.tsx generated');
    return page.contents;
  };

  test('imports useT from the app catalog module the generator was given', () => {
    const source = pageOf({ surface: 'app', catalogModule: '@myapp/i18n' });

    expect(source).toContain("import { useT } from '@myapp/i18n';");
    expect(source).toContain('const t = useT();');
    // Registration is a side effect of importing that module. A page reaching straight for
    // `@ultimat3/i18n` renders strings while depending on nothing that registers them, which is
    // the app issue #249 reported — and the generator is where that idiom came from.
    expect(source).not.toContain("from '@ultimat3/i18n'");
  });

  test("`meta` takes the router's own `t`, so the page has one import and not two", () => {
    expect(pageOf({ surface: 'site', catalogModule: '@myapp/i18n' })).toContain('meta: ({ t }) =>');
  });

  test('an app with no catalog module keeps the framework import — never one that cannot resolve', () => {
    const source = pageOf({ surface: 'app' });

    expect(source).toContain("import { t } from '@ultimat3/i18n';");
    expect(source).not.toContain('useT');
  });
});

describe('unit · the JS budget a generated page declares', () => {
  // `render: 'stream'` with a param may not list prerender() paths: with no `budget.params` the
  // build has nothing to render it at, and the 60kb it declares is compared with nothing, forever.
  test('a [param] page names the value the build weighs it at', () => {
    expect(contentsOf('posts/[id]', 'page.tsx')).toContain(
      "budget: { js: '60kb', params: { id: 'id-1' } },",
    );
    expect(contentsOf('shop/[order-id]/[...rest]', 'page.tsx')).toContain(
      "budget: { js: '60kb', params: { 'order-id': 'order-id-1', rest: 'rest-1' } },",
    );
    const site = routeFiles('blog/[slug]', { surface: 'site' });
    expect(String(site.find((file) => file.path.endsWith('page.tsx'))?.contents)).toContain(
      "budget: { js: '0kb', params: { slug: 'slug-1' } },",
    );
  });

  // `budget.params` on a path with no param is X_ROUTE_MODE_INVALID.
  test('a page with no param declares the number alone', () => {
    expect(contentsOf('posts', 'page.tsx')).toContain("budget: { js: '60kb' },");
  });

  // X_BUDGET_EXCEEDED's fix is "set budget: { js: 'N' } in page.tsx": a generated test repeating the
  // old number made that edit a second red gate.
  test('the generated test holds a budget declared, never its number', () => {
    const generated = contentsOf('posts', 'page.test.ts');
    expect(generated).toContain('expect(page.config.budget.js).toBeDefined();');
    expect(generated).not.toMatch(/\d+kb/);
  });
});
