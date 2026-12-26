// `page.e2e.test.ts`, what `x g route` writes to prove a page's offline promise in a real browser, in
// its own file because the gate types a test by its FILENAME. By surface: a `site/` page is kept once
// opened, an `app/` page is not, unless `personalPages` keeps it for its last member. An app without
// `pwa` promises neither, and its test ends on the page itself.

import { sortedImports } from './imports';
import { titleKey } from './naming';
import { devRoleCookie } from './scaffold-auth';

export interface RouteE2eOptions {
  readonly surface: 'site' | 'app';
  /** The route as declared, `blog/[slug]`. */
  readonly path: string;
  /** The URL that is visited, `blog/slug-1`. */
  readonly url: string;
  /** `@<app>/i18n`, whose scope is the app's name; absent for an app `x new` did not write. */
  readonly catalogModule: string | undefined;
}

/** From `apps/<app>/<surface>/<path>/`, where the test lands. */
const appRoot = (path: string): string =>
  '../'.repeat(3 + path.split('/').filter((part) => part !== '').length);

/**
 * A document is known by its canonical link: the framework writes a page's own address into each one
 * it renders and into no error page, so a kept copy and the offline document both still say which
 * they are. The heading beside it is the catalog's: an app with no such module is asked for none.
 */
const header = ({ path, catalogModule }: RouteE2eOptions, promise: string): string =>
  `// /${path} on a train: ${promise}, asserted in a browser against
// the BUILT output. Its own file because the gate types a test by its FILENAME — an e2eTest in
// page.test.ts is a unit test. Without a browser it reports itself skipped, naming what to run.
${sortedImports([
  ...(catalogModule === undefined ? [] : [`import { useT } from '${catalogModule}';`]),
  "import { defineConfig } from '@ultimat3/core';",
  "import { e2eTest, expect } from '@ultimat3/testing';",
])}
import { config } from '${appRoot(path)}app.config';

// As the framework reads it: what app.config.ts leaves out has its default here.
const { pwa } = defineConfig(config);

/** What the browser shows: a page's canonical link is its own address, and an error has none. */
const shown = () => {
  const link = document.querySelector<HTMLLinkElement>('link[rel=canonical]');
  const heading = document.querySelector('h1')?.textContent;
  return { route: link && new URL(link.href).pathname, heading };
};

/** Whether the service worker holds this page, five seconds at most: it answers first, then stores. */
const kept = async (): Promise<boolean> => {
  for (let turn = 0; turn < 50; turn += 1) {
    if ((await caches.match(location.href)) !== undefined) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
};
`;

const own = ({ path, url, catalogModule }: RouteE2eOptions): string =>
  catalogModule === undefined
    ? `  const own = { route: '/${url}' };`
    : `  const own = {
    route: '/${url}',
    heading: useT()('${titleKey(path)}'),
  };`;

/** The visit as nobody: a page \`x dev\`'s stand-in viewer asks for is private, and never kept. */
const asNobody = (module: string | undefined, url: string): string => {
  const app = /^@([^/]+)\//.exec(module ?? '')?.[1];
  return app === undefined
    ? ''
    : `
  // As nobody, whom a public page is the same for. To \`x dev\` a visitor with no session is a
  // stand-in viewer, and a page made for someone is private: the worker keeps none.
  await page.evaluate(() => cookieStore.set('${devRoleCookie(app)}', 'nobody'));
  await page.goto('/${url}');`;
};

/** The first visit, and what has to stand before the network is cut. */
const OPENED = `  // This page: a 404 and a sign-in page open as well.
  expect(await page.evaluate(shown)).toMatchObject(own);
  // No service worker without \`pwa.enabled\`: such an app promises nothing offline.
  if (!pwa.enabled) return;
  // \`offline()\` cuts the worker's network too: what it holds has to be there before the cut.
  await page.waitForServiceWorker();`;

const siteTest = (options: RouteE2eOptions): string => `${header(
  options,
  'once opened, it opens again with no network',
)}
e2eTest('/${options.path} opens offline', async ({ page, offline }) => {
${own(options)}
  await page.goto('/${options.url}');${asNobody(options.catalogModule, options.url)}
${OPENED}
  // Asked for by name: the browser's own cache may answer a reload too, and keeps nothing for long.
  expect(await page.evaluate(kept)).toBe(true);
  await offline();
  await page.reload();
  // Itself again, never the offline document.
  expect(await page.evaluate(shown)).toMatchObject(own);
});
`;

const appTest = (options: RouteE2eOptions): string => `${header(
  options,
  "the offline document, or its last member's own copy",
)}
e2eTest('/${options.path} stays personal', async ({ page, offline }) => {
${own(options)}
  await page.goto('/${options.url}');
${OPENED}
  // A page on app/ is made for whoever asked: kept, the next person on this device would read it.
  // An app that says 'last-member' keeps it all the same, for the one who opened it last.
  const keeps = pwa.offline.personalPages === 'last-member';
  if (keeps) expect(await page.evaluate(kept)).toBe(true);
  await offline();
  await page.goto('/${options.url}');
  const answer = keeps ? own : { route: pwa.offline.fallback };
  expect(await page.evaluate(shown)).toMatchObject(answer);
});
`;

export const routeE2eTest = (options: RouteE2eOptions): string =>
  options.surface === 'site' ? siteTest(options) : appTest(options);
