// `?scope=*` is "every row, not even the default scope", and it survives everything an operator
// does from that list: the filter bar, a sort, the next page, a batch. A control that drops it puts
// the default scope back and hides rows, and nothing on the page says so.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  boolean,
  clearRegistry,
  database,
  entity,
  enumerated,
  memoryDriver,
  text,
} from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import type { AdminApp } from './admin';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const shops = entity('sl_shops', {
  columns: { code: text({ max: 20 }).primaryKey(), title: text({ max: 40 }) },
});
const orders = entity('sl_orders', {
  columns: {
    code: text({ max: 20 }).primaryKey(),
    title: text({ max: 40 }),
    state: enumerated(['open', 'closed']),
    live: boolean(),
    shop: text({ max: 20 }).references(() => shops.code),
  },
  indexes: [{ on: ['title'] }],
});
const notes = entity('sl_notes', {
  columns: {
    code: text({ max: 20 }).primaryKey(),
    done: boolean(),
    shop: text({ max: 20 }).references(() => shops.code),
  },
});
const db = database({ shops, orders, notes }, { driver: memoryDriver() });

const TITLES = ['Ash', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir'];
let admin: AdminApp;

beforeAll(async () => {
  admin = defineAdmin({
    basePath: '/sl',
    entities: [shops, orders, notes],
    db,
    resources: {
      sl_shops: { related: ['sl_notes'], count: true },
      sl_notes: {
        fields: { shop: { filterable: false } },
        scopes: {
          todo: { where: [{ field: 'done', op: 'eq', value: false }], default: true },
        },
      },
      sl_orders: {
        count: true,
        pageSize: 4,
        scopes: {
          open: { where: [{ field: 'state', op: 'eq', value: 'open' }], default: true },
        },
      },
    },
    actions: [
      {
        name: 'order.touch',
        permission: 'sl_orders:write',
        entity: 'sl_orders',
        batch: true,
        handle: async () => undefined,
      },
    ],
  });
  defineRoles({
    ...previousRoles,
    keeper: {
      grants: [
        'admin:read',
        'admin:write',
        ...['sl_shops', 'sl_orders', 'sl_notes'].flatMap((name) =>
          ['read', 'write'].map((verb) => `${name}:${verb}` as const),
        ),
      ],
    },
  });
  await db.shops.insert({ code: 's1', title: 'Shop' });
  for (const [index, title] of TITLES.entries()) {
    await db.orders.insert({
      code: `o${String(index)}`,
      title,
      state: index % 2 === 0 ? 'open' : 'closed',
      live: true,
      shop: 's1',
    });
  }
  for (let index = 0; index < 11; index += 1) {
    await db.notes.insert({ code: `n${String(index)}`, done: true, shop: 's1' });
  }
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const open = (path: string, form?: Readonly<Record<string, unknown>>): Promise<string> =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-1', roles: ['keeper'] }), tz: 'UTC', locale: 'en' }),
    async () => {
      const url = `http://localhost${path}`;
      const matched = adminRouteMatch(admin, new URL(url).pathname);
      if (matched === null) return expect.unreachable(`no admin route matches ${path}`);
      const response = await matched.route.respond({
        ctx: await admin.requestCtx(new Request(url)),
        params: matched.params,
        url,
        method: form === undefined ? 'GET' : 'POST',
        form: form ?? null,
      });
      if (response.kind !== 'document') return expect.unreachable(`${path} redirected`);
      return renderComponent(() => response.body, {}, 'apps/admin/app/admin/page.tsx');
    },
  );

const unescaped = (text: string): string => text.replaceAll('&amp;', '&');
const shown = (html: string): readonly string[] => TITLES.filter((title) => html.includes(title));
const hrefs = (html: string): readonly string[] =>
  [...html.matchAll(/\shref="([^"]*)"/g)].map(([, href = '']) => unescaped(href));
const only = (found: readonly string[], what: string): string =>
  found[0] ?? expect.unreachable(`the page has no ${what}`);

/** What a browser asks for when the filter bar is submitted with `change` picked. */
const submitBar = (html: string, change: Readonly<Record<string, string>>): string => {
  const form =
    [...html.matchAll(/<form[^>]*method="get"[\s\S]*?<\/form>/g)]
      .map(([one]) => one)
      .find((one) => one.includes('name="f.live"')) ?? expect.unreachable('no filter bar');
  const query = new URLSearchParams();
  for (const [tag, name = ''] of form.matchAll(/<(?:input|select)[^>]*\sname="([^"]+)"[^>]*>/g)) {
    query.append(name, change[name] ?? /\svalue="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  return `/sl/sl_orders?${query.toString()}`;
};

describe('unit · `?scope=*` survives what an operator does from the list', () => {
  test('the bare list is the default scope: the rows the others hide', async () => {
    expect(shown(await open('/sl/sl_orders'))).toEqual(['Ash', 'Cedar', 'Elm']);
  });

  test('a filter every row matches takes no row away', async () => {
    const page = await open('/sl/sl_orders?scope=*&sort=title:asc');
    expect(shown(page)).toEqual(['Ash', 'Birch', 'Cedar', 'Dogwood']);
    const next = submitBar(page, { 'f.live': 'true' });
    expect(new URLSearchParams(next.split('?')[1]).get('scope')).toBe('*');
    expect(shown(await open(next))).toEqual(['Ash', 'Birch', 'Cedar', 'Dogwood']);
  });

  test('a list on its default scope submits none, and a named one submits its name', async () => {
    const bare = submitBar(await open('/sl/sl_orders'), {});
    expect(new URLSearchParams(bare.split('?')[1]).has('scope')).toBe(false);
    const named = submitBar(await open('/sl/sl_orders?scope=open'), {});
    expect(new URLSearchParams(named.split('?')[1]).get('scope')).toBe('open');
  });

  test('a sort and the next page keep it', async () => {
    const page = await open('/sl/sl_orders?scope=*&sort=title:asc');
    // From the table on: the scope tabs above it each name a scope of their own.
    const kept = hrefs(page.slice(page.indexOf('<table'))).filter((href) =>
      /[?&](?:sort|cursor)=/.test(href),
    );
    expect(kept.length).toBeGreaterThan(1);
    for (const href of kept) expect(new URLSearchParams(href.split('?')[1]).get('scope')).toBe('*');
    const next = only(
      kept.filter((href) => href.includes('cursor=')),
      'next page',
    );
    expect(shown(await open(next))).toEqual(['Elm', 'Fir']);
  });

  test('a batch’s way back is the list it was run from', async () => {
    const from = '/sl/sl_orders?scope=*&f.live=true';
    const html = await open(from, {
      _operation: 'batch',
      name: 'order.touch',
      selection: 'checked',
      ids: ['o1'],
    });
    // Past the shell: the navigation's own link is the bare list.
    expect(hrefs(html.slice(html.indexOf('<main'))).at(-1)).toBe(from);
  });
});

describe('unit · a link beside a number opens the rows the number counted', () => {
  test('the home tile counts every row, so its list is the unscoped one', async () => {
    const home = await open('/sl');
    const tile = only(
      [
        ...home.matchAll(/<a[^>]*href="([^"]*)"[^>]*>(?:(?!<\/a>)[\s\S])*admin-count-sl_orders/g),
      ].map(([, href = '']) => unescaped(href)),
      'tile',
    );
    expect(tile).toBe('/sl/sl_orders?scope=*');
    // No default scope: the bare URL already is every row.
    expect(home).toMatch(/href="\/sl\/sl_shops"[^>]*>(?:(?!<\/a>)[\s\S])*admin-count-sl_shops/);
  });

  test('a related card’s "all" is not its resource’s default scope, filterable key or not', async () => {
    const card = await open('/sl/sl_shops/s1');
    expect(hrefs(card)).toContain('/sl/sl_notes?scope=*');
  });
});
