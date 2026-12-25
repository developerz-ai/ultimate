// The friends screen, rendered for the seeded viewer: who may be answered, under which key, and
// what day each row says.
//
// The page module is imported DYNAMICALLY: Bun loads a file's static imports before executing any
// of them, so a static import would compile before `@ultimat3/render` installs the `.tsx` loader.

import { beforeAll, expect, test } from 'bun:test';
// Side-effect import: `defineCatalogs()` runs on the way through, and without it every `t()` here
// renders ⟦key⟧ — which the last assertion is what checks for.
import '@social-media-clone/i18n';
import { seedDemo } from '@social-media-clone/db';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { seedId } from '@ultimat3/entity';
import { renderComponent } from '@ultimat3/render/server';
import type { FriendsScreen } from './screen';
import { friendsScreen } from './screen';

const FILE = 'apps/web/app/friends/page.tsx';
const KENJI = seedId('user:kenji');

let page: typeof import('./page');
let seeded: FriendsScreen;

beforeAll(async () => {
  page = await import('./page');
  await seedDemo();
  seeded = await friendsScreen(seedId('user:user'));
});

const render = (screen: FriendsScreen | null): Promise<string> =>
  runWithContext(ctxOf({ tz: 'UTC', locale: 'en' }), async () =>
    renderComponent(() => page.Page({ data: { screen, formKey: 'page-key' } }), {}, FILE),
  );

/** The hidden fields of every form that posts to `action`. */
const formsTo = (html: string, action: string): readonly Record<string, string>[] =>
  html
    .split('<form')
    .filter((form) => form.includes(`action="${action}"`))
    .map((form) =>
      Object.fromEntries(
        [...form.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((field) => [
          field[1] ?? '',
          field[2] ?? '',
        ]),
      ),
    );

test('unit · only a request the viewer received can be answered, each answer under the form key', async () => {
  expect(seeded.incoming.map((edge) => edge.person.id)).toEqual([KENJI]);
  expect(formsTo(await render(seeded), '/api/friends/respond')).toEqual([
    { x_form_key: 'page-key', requesterId: KENJI, decision: 'accept' },
    { x_form_key: 'page-key', requesterId: KENJI, decision: 'decline' },
  ]);
});

test('unit · a person the viewer blocked can be unblocked, under the same key', async () => {
  expect(formsTo(await render(seeded), '/api/users/unblock')).toEqual([]);
  const html = await render({ ...seeded, blocked: seeded.incoming });
  expect(formsTo(html, '/api/users/unblock')).toEqual([{ x_form_key: 'page-key', userId: KENJI }]);
});

test('unit · a row says the day, and no time', async () => {
  const html = await render(seeded);
  expect(html).toContain('Asked Feb 1, 2026<');
  expect(html).not.toMatch(/\d:\d\d/);
  expect(html).not.toContain('⟦');
});

test('unit · with nobody signed in it renders the frame and no list', async () => {
  const html = await render(null);
  expect(html.match(/<main/g)?.length).toBe(1);
  expect(html).not.toContain('Kenji');
});
