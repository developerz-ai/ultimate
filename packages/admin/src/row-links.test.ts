// Every link and form the admin draws for a row opens THAT row, whatever its key holds: a text key
// may carry `/`, `#`, `?`, `%` or a space. Unencoded, a form posts to no route, or to another row.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text } from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import type { AdminRouteResponse } from './screen-frame';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const skus = entity('rl_skus', {
  columns: { code: text({ max: 60 }).primaryKey(), title: text({ max: 80 }) },
});
const lines = entity('rl_lines', {
  columns: {
    ref: text({ max: 60 }).primaryKey(),
    note: text({ max: 80 }),
    sku: text({ max: 60 }).references(() => skus.code),
  },
});
const db = database({ skus, lines }, { driver: memoryDriver() });

const KEYS = ['acme/1', 'acme/edit', 'b#2', 'b', 'c?x=1', '50%', '%41', 'two words', 'żółć'];
const ran: string[] = [];
let admin: AdminApp;

beforeAll(async () => {
  admin = defineAdmin({
    basePath: '/rl',
    entities: [skus, lines],
    db,
    resources: { rl_skus: { related: ['rl_lines'] } },
    actions: [
      {
        name: 'sku.note',
        permission: 'rl_skus:write',
        entity: 'rl_skus',
        input: t.object({ note: t.string.min(2) }),
        handle: async ({ input }) => {
          ran.push(`note ${String(input['id'])}`);
        },
      },
      {
        name: 'sku.touch',
        permission: 'rl_skus:write',
        entity: 'rl_skus',
        batch: true,
        when: (row) => row['code'] === 'b',
        handle: async ({ input }) => {
          ran.push(`touch ${String(input['id'])}`);
        },
      },
    ],
  });
  defineRoles({
    ...previousRoles,
    keeper: {
      grants: [
        'admin:read',
        'admin:write',
        'admin:destroy',
        ...['rl_skus', 'rl_lines'].flatMap((name) =>
          ['read', 'write', 'delete'].map((verb) => `${name}:${verb}` as const),
        ),
      ],
    },
  });
  for (const code of KEYS) {
    await db.skus.insert({ code, title: `Sku ${code}` });
    await db.lines.insert({ ref: `line/${code}`, note: 'n', sku: code });
  }
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

type Form = Readonly<Record<string, unknown>>;

const open = (
  path: string,
  form?: Form,
): Promise<{ readonly response: AdminRouteResponse; readonly html: string }> =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-1', roles: ['keeper'] }), tz: 'UTC', locale: 'en' }),
    async () => {
      // What a browser does with an address: `#…` never leaves it, `?…` is not the path.
      const url = new URL(path, 'http://localhost');
      url.hash = '';
      const matched = adminRouteMatch(admin, url.pathname);
      if (matched === null) return expect.unreachable(`no admin route matches ${path}`);
      const response = await matched.route.respond({
        ctx: await admin.requestCtx(new Request(url)),
        params: matched.params,
        url: url.href,
        method: form === undefined ? 'GET' : 'POST',
        form: form ?? null,
      });
      const html =
        response.kind === 'document'
          ? await renderComponent(() => response.body, {}, 'apps/admin/app/admin/page.tsx')
          : '';
      return { response, html };
    },
  );

const unescaped = (text: string): string =>
  text.replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&');

/** Every row a page's links and form targets open, as `<resource> <id>`. */
const rowsOpenedBy = (html: string): readonly string[] =>
  [...html.matchAll(/\s(?:href|action)="([^"]*)"/g)].flatMap(([, raw = '']) => {
    const address = unescaped(raw);
    const resource = ['rl_skus', 'rl_lines'].find((name) => address.startsWith(`/rl/${name}/`));
    if (resource === undefined) return [];
    const url = new URL(address, 'http://localhost');
    const id = adminRouteMatch(admin, url.pathname)?.params['id'];
    // `/new` and the lookup hold no row.
    if (id === undefined && /\/(?:new|_?lookup)$/.test(url.pathname)) return [];
    return [`${resource} ${id ?? `NO ROW: ${address}`}`];
  });

const at = (id: string): string => `/rl/rl_skus/${encodeURIComponent(id)}`;

describe('unit · every link to a row opens that row', () => {
  for (const id of KEYS) {
    test(`the detail page of ${JSON.stringify(id)}: its edit, delete, actions and related rows`, async () => {
      const { html } = await open(at(id));
      expect(new Set(rowsOpenedBy(html))).toEqual(
        new Set([`rl_skus ${id}`, `rl_lines line/${id}`]),
      );
    });

    test(`the action form of ${JSON.stringify(id)} posts to it, and comes back to it`, async () => {
      const form = await open(`${at(id)}?action=sku.note`);
      expect(new Set(rowsOpenedBy(form.html))).toEqual(new Set([`rl_skus ${id}`]));

      const target = unescaped(/<form[^>]*method="post"[^>]*>/.exec(form.html)?.[0] ?? '');
      const action = /action="([^"]*)"/.exec(target)?.[1] ?? expect.unreachable('no post form');
      ran.length = 0;
      const { response } = await open(action, {
        _operation: 'action',
        name: 'sku.note',
        'input.note': 'hello',
      });
      expect(ran).toEqual([`note ${id}`]);
      expect(response).toEqual({ kind: 'redirect', location: at(id) });
    });
  }

  test('the list, the lookup and the rows a batch refused', async () => {
    const all = new Set(KEYS.map((id) => `rl_skus ${id}`));
    expect(new Set(rowsOpenedBy((await open('/rl/rl_skus')).html))).toEqual(all);
    expect(new Set(rowsOpenedBy((await open('/rl/rl_skus/lookup')).html))).toEqual(all);

    ran.length = 0;
    const { html } = await open('/rl/rl_skus', {
      _operation: 'batch',
      name: 'sku.touch',
      selection: 'checked',
      ids: KEYS,
    });
    expect(ran).toEqual(['touch b']);
    const refused = KEYS.filter((id) => id !== 'b').map((id) => `rl_skus ${id}`);
    expect(new Set(rowsOpenedBy(html))).toEqual(new Set(refused));
  });
});
