// The inbox, rendered.
//
// The seed gives the demo user three rows, so an empty inbox is what a person who just signed up
// sees and nobody opening the demo does.
//
// The page module is imported DYNAMICALLY: Bun loads a file's static imports before executing any
// of them, so a static import would compile before `@ultimat3/render` installs the `.tsx` loader.

import { beforeAll, expect, test } from 'bun:test';
// Side-effect import: `defineCatalogs()` runs on the way through, and without it every `t()` here
// renders ⟦key⟧ — which the last assertion is what checks for.
import '@social-media-clone/i18n';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { routeDataFor } from '@ultimat3/render';
import { renderComponent } from '@ultimat3/render/server';

const FILE = 'apps/web/app/notifications/page.tsx';

let page: typeof import('./page');

beforeAll(async () => {
  page = await import('./page');
});

test('unit · the empty inbox renders instead of throwing, and says why it is empty', async () => {
  const url = 'http://localhost/notifications';
  const html = await runWithContext(ctxOf({ tz: 'UTC', locale: 'en' }), async () => {
    // The route's own `load`, through the one resolver every render mode uses.
    const data = await routeDataFor(page.config, { params: {}, url });
    return renderComponent(() => page.Page({ data, url }), {}, FILE);
  });

  expect(html).toContain('Nothing has happened yet.');
  expect(html).toContain('0 unread');
  // Inside the app's own frame, not a bare `<main>` — one `<main>`, one skip link, one footer.
  expect(html).toContain('href="#main"');
  expect(html.match(/<main/g)?.length).toBe(1);
  expect(html).not.toContain('⟦');
});
