// The landing page `x new` writes: how the service worker keeps it. What it renders is the generated
// `page.test.ts`'s, and that its config is one `defineRoute` takes is `emitted-routes.test.ts`'s.

import { expect, test } from 'bun:test';
import { names } from './naming';
import { siteFiles } from './scaffold-site';

// The mode is copied from page to page, so the first one decides for the whole site.
test('the first page is kept once opened, and says what precache would cost', () => {
  const page = siteFiles(names('acme')).find((file) => file.path === 'apps/web/site/page.tsx');
  expect(String(page?.contents)).toMatch(
    /\/\/ .*'precache'.*every visitor.*\n.*locale.*\n {2}offline: 'runtime',/,
  );
  expect(String(page?.contents)).not.toContain("offline: 'precache'");
});
