// `x g route <path>` — a URL, its render mode, its metadata, its offline strategy and its budget.
//
// Two generated tests, because the gate types a test by its filename: `page.test.ts` pins metadata
// presence and the budget declaration on the `unit` step, `page.e2e.test.ts` pins the offline
// fallback on the `e2e` step. A route with no title is an SEO regression and a route with no
// fallback is a blank screen on a train.

import { catalogJson } from './catalog-json';
import { sortedImports } from './imports';
import { catalogPath, resolveLocales } from './locales';
import type { GeneratedFile } from './naming';
import { kebab, pascal, titleKey } from './naming';

export type Surface = 'site' | 'app';

/**
 * `stream` on `app/`: the surface's default (`surfaces.ts`), and a stream is always
 * `private, no-store` where an ungated `ssr` page may be public. A page with no `<Hole>` pays
 * nothing for it (`renderStreamHtml`), and the first read an author moves into one streams.
 */
const RENDER: Record<Surface, string> = { site: 'isr', app: 'stream' };
/**
 * `app` is `'visible'` on a page the generator writes with no island, and that is not an oversight.
 * A declared strategy costs nothing when there is nothing to hydrate — `hydrateRuntime` is emitted
 * per island DIRECTIVE and answers `''` for a page with none (`packages/render/src/hydrate.ts`), so
 * `x routes` reads `visible` while the document ships 0 bytes. What it buys is that adding the
 * first island is one edit: a declared `'never'` beside an island is `X_ISLAND_NOT_HYDRATED`, which
 * `defineRoute` refuses on purpose, so the scaffold would break at the moment it is first used.
 */
const HYDRATE: Record<Surface, string> = { site: 'never', app: 'visible' };
/**
 * `runtime` on both surfaces, because the mode is copied from page to page: `precache` here made one
 * app fetch 36 documents ahead of a visitor who had opened one. A page still opens offline once
 * somebody has opened it, the first of the visit included (the worker warms it).
 */
export const SITE_OFFLINE = `// Kept once somebody opens it. 'precache' is a download for every visitor, opened or not, and
  // once per locale: for the offline document, and a page that has to open unvisited.
  offline: 'runtime',`;
/** The page nobody opens before they need it, by the name `X_PWA_NO_OFFLINE_FALLBACK`'s fix has. */
const OFFLINE_DOCUMENT = `// What a visitor with no connection gets, so every visitor's browser fetches it ahead.
  offline: 'precache',`;
const isOfflineDocument = (surface: Surface, path: string): boolean =>
  surface === 'site' && segmentsOf(path).join('/') === 'offline';
const offlineLines = (surface: Surface, path: string): string =>
  surface === 'app'
    ? "offline: 'runtime',"
    : isOfflineDocument(surface, path)
      ? OFFLINE_DOCUMENT
      : SITE_OFFLINE;
/**
 * Structured, not a literal string: the route and the test that pins it read the same fact.
 *
 * `js` is the one budget a route can declare: it is the one the build weighs. `lcp` was scaffolded
 * here once and then deleted from `RouteBudget` itself — nothing in the framework observes a
 * paint, so it read as declared and was never weighed.
 */
const BUDGET: Record<Surface, { readonly js: string }> = {
  site: { js: '0kb' },
  app: { js: '60kb' },
};
/**
 * The line every generated page test holds a budget by. Declared, never the number: the `budgets`
 * step compares that with the built bytes, and the raise its finding asks for is an edit to the page
 * — a test that repeated the literal turned following the `fix:` into a second red gate.
 */
export const BUDGET_DECLARED = `  // Declared, not repeated: \`x verify\` weighs the build against the number in page.tsx.
  expect(page.config.budget.js).toBeDefined();`;
/** `isr` without a trigger is `static` wearing a costume — @ultimat3/render rejects it at boot. */
const REVALIDATE: Record<Surface, string> = { site: "\n  revalidate: { ttl: '1h' },", app: '' };

/** `[slug]`, `[...rest]` — the repo's own convention (`app/posts/[id]`, `site/blog/[slug]`). */
const DYNAMIC_SEGMENT = /^\[(?<spread>\.\.\.)?(?<name>[^\]]+)\]$/;

/**
 * One URL segment. `kebab()` strips `[` and `]` along with every other non-alphanumeric, so
 * `x g route "posts/[slug]"` scaffolded `apps/web/app/posts/slug/page.tsx` — a different, STATIC
 * route — and reported `ok:true` with no warning. A dynamic segment is now kept exactly as the
 * author wrote it: its name is the key the router puts in `params`, so kebabing it renamed
 * `[orderId]` to `[order-id]` behind the author's back — the page read `params.orderId` and got
 * `undefined`.
 */
export const routeSegment = (part: string): string =>
  DYNAMIC_SEGMENT.test(part) ? part : kebab(part);

const segmentsOf = (path: string): readonly string[] =>
  path
    .split('/')
    .filter((part) => part.length > 0)
    .map(routeSegment);

/** Every `[param]` the URL declares, in order — what a render actually hands the page. */
export const routeParams = (path: string): readonly string[] =>
  segmentsOf(path).flatMap((part) => {
    const name = DYNAMIC_SEGMENT.exec(part)?.groups?.['name'];
    return name === undefined ? [] : [name];
  });

/**
 * Where the page lands. Exported because an island's `src` is resolved relative to the PAGE, and
 * only this function knows where `x g resource`'s page went — a second copy of the formula in the
 * resource generator is how the specifier it prints stops matching the file it writes.
 */
export const routeDir = (surface: Surface, path: string, app = 'web'): string =>
  `apps/${app}/${surface}/${segmentsOf(path).join('/')}`;

/**
 * How the generated page reaches a string, and it is the whole reason this generator takes an app
 * module at all. `useT()` comes from the app's own catalog module — the one that calls
 * `defineCatalogs()` — so a page that renders a string DEPENDS on the module that registers them.
 * Reaching straight for `t` in `@ultimat3/i18n` renders strings while depending on nothing, which
 * is how a shipped app served `⟦app.play.title⟧` on every page with a green gate (issue #249), and
 * this generator is where that idiom came from.
 *
 * An app with no catalog module keeps the framework import: emitting one that cannot resolve would
 * trade a wrong idiom for a file that does not compile.
 */
const catalogImport = (module: string | undefined): string =>
  module === undefined
    ? "import { t } from '@ultimat3/i18n';"
    : `import { useT } from '${module}';`;

/** `useT()` is per render, so the body binds it; `meta` takes the router's own `t`. */
const translatorBinding = (module: string | undefined): string =>
  module === undefined ? '' : '\n  const t = useT();\n';

// The component is `Page` in every route file: the name the router looks for first
// (`pageComponentOf`) and the one both tracked apps use. It was `<Name>Page` — `PostsPage`,
// `PricingPage` — found only by the router's fallback, and a second spelling of one thing.
const pageSource = (surface: Surface, path: string, module: string | undefined): string => {
  return `// Route: /${path} on the ${surface} surface. Config first: render mode, offline
// strategy and budget are declarations, not runtime choices.

${sortedImports([catalogImport(module), `import { defineRoute } from '@ultimat3/render';`])}
import styles from './page.module.scss';

export const config = defineRoute({
  render: '${RENDER[surface]}',${REVALIDATE[surface]}
  hydrate: '${HYDRATE[surface]}',
  ${offlineLines(surface, path)}
  budget: ${budgetLiteral(surface, path)},
  meta: ({ t }) => ({
    title: t('${titleKey(path)}'),
    description: t('${titleKey(path).replace('.title', '.description')}'),
  }),
});

export function Page() {${translatorBinding(module)}
  return (
    <main class={styles.page}>
      <h1>{t('${titleKey(path)}')}</h1>
    </main>
  );
}
`;
};

const styleSource =
  (): string => `// Semantic tokens only — a raw hex here is refused by the boundaries step (guards/raw-colour.ts), not by lint — a dark-theme bug in every scheme but the one it was written in.
@use '@ultimat3/ui/tokens' as tokens;

.page {
  padding: tokens.space(6);
  background: tokens.role('bg');
  color: tokens.role('fg');
}
`;

/** A value for a `[param]`, distinct per parameter so a two-param URL reads unambiguously. */
const sampleValue = (name: string): string => `${name}-1`;

/** The URL a render would actually match, with every `[param]` filled in. */
const sampleUrl = (path: string): string =>
  segmentsOf(path)
    .map((part) => {
      const name = DYNAMIC_SEGMENT.exec(part)?.groups?.['name'];
      return name === undefined ? part : sampleValue(name);
    })
    .join('/');

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * A single-quoted TS string literal — the repo's (and the scaffold's Biome config's) quote style,
 * so the generated file passes `lint` as written. `JSON.stringify` does the escaping.
 */
const singleQuoted = (value: string): string =>
  `'${JSON.stringify(value).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;

/** An object key as TS accepts it: bare when it is an identifier, quoted when it is not. */
const objectKey = (name: string): string => (IDENTIFIER.test(name) ? name : singleQuoted(name));

/**
 * The params object that URL implies. `{}` was a lie for every dynamic route; a bare
 * `order-id:` key was a syntax error in the test of every kebab-named param.
 */
const paramsLiteral = (path: string): string => {
  const params = routeParams(path);
  if (params.length === 0) return '{}';
  return `{ ${params.map((name) => `${objectKey(name)}: ${singleQuoted(sampleValue(name))}`).join(', ')} }`;
};

/**
 * A page with a `[param]` names the value the build weighs it at: a budget with none is compared
 * with nothing on `app/`, and refused (`X_BUDGET_PARAMS_UNDECLARED`) on `site/`.
 */
const budgetLiteral = (surface: Surface, path: string): string =>
  routeParams(path).length === 0
    ? `{ js: '${BUDGET[surface].js}' }`
    : `{ js: '${BUDGET[surface].js}', params: ${paramsLiteral(path)} }`;

const routeTest = (
  surface: Surface,
  path: string,
  module: string | undefined,
): string => `// /${path}, rendered: the heading a visitor reads, the metadata a search result renders, and the
// render mode, offline strategy and budget the route promises. A route with no title is an SEO
// regression; one whose page throws is a 500 the config alone never shows.
${sortedImports([
  catalogImport(module),
  "import { expect, renderRoute, unitTest } from '@ultimat3/testing';",
])}
import * as page from './page';

// What a request gives this route: the URL it matched and the params in it. \`renderRoute\` resolves
// the route's data once and hands \`meta\` and the page that one object, as every render mode does.
const request = {
  url: 'https://example.test/${sampleUrl(path)}',
  params: ${paramsLiteral(path)},
};

unitTest('the page renders its title as its one heading', async () => {${module === undefined ? '' : '\n  const t = useT();'}
  const view = await renderRoute(page, request);
  expect(view.html.match(/<h1\\b/g)).toHaveLength(1);
  expect(view.text).toBe(t('${titleKey(path)}'));
});

unitTest('it declares the metadata a search result renders', async () => {${module === undefined ? '' : '\n  const t = useT();'}
  const view = await renderRoute(page, request);
  expect(view.meta.title).toBe(t('${titleKey(path)}'));
  expect(view.meta.description).toBe(t('${titleKey(path).replace('.title', '.description')}'));
});

// The only budget this route declares, because it is the only one the build can weigh: nothing
// in the framework observes a paint, so an lcp budget would be a number pinned here and never
// compared against anything.
unitTest('it declares its render mode, offline strategy and byte budget', async () => {
  const view = await renderRoute(page, request);
  expect(page.config.render).toBe('${RENDER[surface]}');
  expect(page.config.offline).toBe('${isOfflineDocument(surface, path) ? 'precache' : 'runtime'}');
${BUDGET_DECLARED}
  // No island yet: what the page ships is what the config says, until the first \`island()\`.
  expect(view.islands).toEqual([]);
});
`;

/**
 * The offline assertion, in its own file — and that is the whole point of the split. The gate
 * types a test by its FILENAME, so an `e2eTest` living in `page.test.ts` was classified as a UNIT
 * test and could never reach the `e2e` step no matter what drove it. `page.e2e.test.ts` is the
 * name the `e2e` step selects on.
 */
const routeE2eTest = (
  path: string,
): string => `// /${path} on a train: the offline fallback, asserted against the BUILT output. Its own file
// because the gate types a test by its FILENAME — an e2eTest in page.test.ts is a unit test.
import { e2eTest, expect } from '@ultimat3/testing';

// Runs under the \`e2e\` step, against the BUILT output. Without a registered browser driver
// \`e2eTest\` reports itself skipped, naming the command that builds what it would drive.
e2eTest('/${path} renders offline', async ({ page, offline }) => {
  await page.goto('/${sampleUrl(path)}');
  // \`offline()\` cuts the service worker's network too, so the reload is answered from its cache
  // or not at all — which needs the worker in control of this page before the cut.
  await page.waitForServiceWorker();
  await offline();
  await page.reload();
  expect(await page.title()).not.toBe('');
});
`;

const catalogSource = (path: string): string =>
  catalogJson({
    [titleKey(path)]: pascal(path.split('/').at(-1) ?? 'Page'),
    [titleKey(path).replace('.title', '.description')]: 'Describe this page for search results.',
  });

export interface RouteOptions {
  readonly surface: Surface;
  /** Every locale the catalog entry ships for. Defaults to `['en']` — an app narrows or grows it. */
  readonly locales?: readonly string[];
  /**
   * The app's own catalog module — `@<app>/i18n`, read off `packages/i18n/package.json` by
   * `resolveCatalogModule`. Absent for an app that ships no such package, and only then does the
   * generated page fall back to importing `t` from `@ultimat3/i18n`.
   */
  readonly catalogModule?: string;
  /** The app workspace the page lands in, `apps/<app>/` — `x g route --app`. Default `web`. */
  readonly app?: string;
}

export function routeFiles(rawPath: string, options: RouteOptions): readonly GeneratedFile[] {
  const path = rawPath.replace(/^\/+/, '');
  const dir = routeDir(options.surface, path, options.app);
  const locales = resolveLocales(options.locales);
  return [
    { path: `${dir}/page.tsx`, contents: pageSource(options.surface, path, options.catalogModule) },
    { path: `${dir}/page.module.scss`, contents: styleSource() },
    {
      path: `${dir}/page.test.ts`,
      contents: routeTest(options.surface, path, options.catalogModule),
    },
    { path: `${dir}/page.e2e.test.ts`, contents: routeE2eTest(path) },
    ...locales.map((locale) => ({
      path: catalogPath(locale),
      contents: catalogSource(path),
      merge: 'json' as const,
    })),
  ];
}
