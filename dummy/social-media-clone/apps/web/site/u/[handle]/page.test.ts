// A public profile, rendered: somebody's posts, somebody with none to show, and a handle nobody
// holds, each with the `<title>` that describes it.
//
// The page module is imported DYNAMICALLY: Bun loads a file's static imports before executing any
// of them, so a static import would compile before `@ultimat3/render` installs the `.tsx` loader.

import { beforeAll, expect, test } from 'bun:test';
// Side-effect import: `defineCatalogs()` runs on the way through, and without it every `t()` here
// renders ⟦key⟧ — which `render` checks for.
import '@social-media-clone/i18n';
import { seedDemo } from '@social-media-clone/db';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { metaContextFor, routeDataFor } from '@ultimat3/render';
import { renderComponent } from '@ultimat3/render/server';

const FILE = 'apps/web/site/u/[handle]/page.tsx';

let page: typeof import('./page');

beforeAll(async () => {
  page = await import('./page');
  await seedDemo();
});

/** `/u/<handle>` as anybody opens it, with the title its head carries. */
const open = (handle: string) =>
  runWithContext(ctxOf({ tz: 'UTC', locale: 'en' }), async () => {
    const url = `http://localhost/u/${handle}`;
    const route = { params: { handle }, url };
    const data = await routeDataFor(page.config, route);
    const html = await renderComponent(() => page.Page({ data, url }), {}, FILE);
    expect(html).not.toContain('⟦');
    return { html, title: (await page.config.meta(metaContextFor(route, data))).title ?? '' };
  });

test('unit · a profile is their name and their public posts', async () => {
  const { html, title } = await open('ada');
  expect(html).toContain('@ada');
  expect(html).toContain('Visibility here is relational');
  expect(html).not.toContain('Friends-only');
  expect(title).toContain('ada');
});

test('unit · somebody with no public post is the empty state, not a thrown renderer', async () => {
  const { html } = await open('admin');
  expect(html).toContain('@admin');
  expect(html).not.toContain('<article');
  expect(html).toContain('Nothing here that a signed-out reader may see');
});

test('unit · a handle nobody holds is a dead end with a door, kept out of an index', async () => {
  const { html, title } = await open('nobody-at-all');
  expect(html).toContain('href="/feed"');
  expect(html).not.toContain('@nobody-at-all');
  expect(title).toBe('No such profile');
});
