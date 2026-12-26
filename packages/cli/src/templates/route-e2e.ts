// `page.e2e.test.ts`, what `x g route` writes to prove a page's offline promise in a real browser. In
// its own file there because the gate types a test by its FILENAME: an `e2eTest` in `page.test.ts` is
// a unit test. Two promises, by surface: a `site/` page is kept once opened, an `app/` page never is,
// unless the app's `personalPages` keeps it for its last member.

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

const header = (path: string, promise: string, imports = ''): string =>
  `// /${path} on a train: ${promise}, asserted in a browser against
// the BUILT output. Its own file because the gate types a test by its FILENAME — an e2eTest in
// page.test.ts is a unit test. Without a browser it reports itself skipped, naming what to run.
import { e2eTest, expect } from '@ultimat3/testing';${imports}

const heading = (): string => document.querySelector('h1')?.textContent ?? '';
`;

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

/** In the worker's own caches, waited for: it stores a page after it has answered it. */
const KEPT = `
/** Whether the service worker holds this page, five seconds at most: it answers first, then stores. */
const kept = async (): Promise<boolean> => {
  for (let turn = 0; turn < 50; turn += 1) {
    if ((await caches.match(location.href)) !== undefined) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
};
`;

const siteTest = ({ path, url, catalogModule }: RouteE2eOptions): string => `${header(
  path,
  'once opened, it opens again with no network',
)}${KEPT}
e2eTest('/${path} opens offline', async ({ page, offline }) => {
  await page.goto('/${url}');${asNobody(catalogModule, url)}
  const opened = await page.evaluate(heading);
  // \`offline()\` cuts the service worker's network too, so its copy has to be there before the cut.
  // Asked for by name: the browser's own cache may answer a reload as well, and holds nothing for long.
  await page.waitForServiceWorker();
  expect(await page.evaluate(kept)).toBe(true);
  await offline();
  await page.reload();
  // The page itself: the offline document has a title too, so any title at all proved nothing.
  expect(await page.evaluate(heading)).toBe(opened);
});
`;

/** From `apps/<app>/app/<path>/`, where the test lands. */
const appRoot = (path: string): string =>
  '../'.repeat(3 + path.split('/').filter((part) => part !== '').length);

const appTest = ({ path, url }: RouteE2eOptions): string => `${header(
  path,
  "the offline document, or its last member's own copy",
  `\nimport { config } from '${appRoot(path)}app.config';`,
)}${KEPT}
e2eTest('/${path} stays personal', async ({ page, offline }) => {
  await page.goto('/${url}');
  const opened = await page.evaluate(heading);
  // \`offline()\` cuts the service worker's network too, so the visit is answered from its cache
  // or not at all — which needs the worker in control of this page before the cut.
  await page.waitForServiceWorker();
  // A page on app/ is made for whoever asked: kept, the next person on this device would read it.
  // An app that says 'last-member' keeps it all the same, for the one who opened it last.
  const keeps = config.pwa.offline.personalPages === 'last-member';
  if (keeps) expect(await page.evaluate(kept)).toBe(true);
  await offline();
  await page.goto('/${url}');
  const shown = await page.evaluate(heading);
  expect(shown).not.toBe('');
  expect(shown === opened).toBe(keeps);
});
`;

export const routeE2eTest = (options: RouteE2eOptions): string =>
  options.surface === 'site' ? siteTest(options) : appTest(options);
