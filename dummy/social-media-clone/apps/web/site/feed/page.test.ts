// The public feed, rendered: the seeded posts as anybody reads them, and the empty state a fresh
// deployment shows before its first post.
//
// The page module is imported DYNAMICALLY: Bun loads a file's static imports before executing any
// of them, so a static import would compile before `@ultimat3/render` installs the `.tsx` loader.

import { beforeAll, expect, test } from 'bun:test';
// Side-effect import: `defineCatalogs()` runs on the way through, and without it every `t()` here
// renders ⟦key⟧ — which the last assertion is what checks for.
import '@social-media-clone/i18n';
import { seedDemo } from '@social-media-clone/db';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { routeDataFor } from '@ultimat3/render';
import { renderComponent } from '@ultimat3/render/server';
import type { FeedItem } from './service';

const FILE = 'apps/web/site/feed/page.tsx';
const URL_OF = 'http://localhost/feed';

let page: typeof import('./page');

beforeAll(async () => {
  page = await import('./page');
});

const asAnybody = <T>(work: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ tz: 'UTC', locale: 'en' }), work);

const render = (data: { readonly items: readonly FeedItem[] }): Promise<string> =>
  asAnybody(async () => renderComponent(() => page.Page({ data, url: URL_OF }), {}, FILE));

test('unit · no post at all is the empty state, not a thrown renderer', async () => {
  const html = await render({ items: [] });
  expect(html).toContain('Nothing public to read yet');
  expect(html).not.toContain('<article');
  expect(html.match(/<main/g)).toHaveLength(1);
  expect(html).not.toContain('⟦');
});

test('unit · the loaded feed names each author, and holds no friends-only post', async () => {
  await seedDemo();
  // The route's own `load`, through the one resolver every render mode uses.
  const data = await asAnybody(() => routeDataFor(page.config, { params: {}, url: URL_OF }));
  const html = await render(data);
  expect(html.match(/<article/g)).toHaveLength(data.items.length);
  expect(html).toContain('href="/u/ada"');
  expect(html).toContain('Visibility here is relational');
  expect(html).not.toContain('Friends-only');
  expect(html).not.toContain('⟦');
});
