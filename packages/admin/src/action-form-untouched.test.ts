// An action's form as a browser submits it: an input the operator left alone reaches the handler as
// absent (its own default, or null where the schema has nothing else to say), never as a choice the
// control made — an unticked box is no "no", and a select's first option is not an answer.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import { browserForm } from './browser-form-fixture';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const orders = entity('af_orders', {
  columns: { id: uuid().primaryKey(), title: text({ max: 80 }) },
});
const db = database({ orders }, { driver: memoryDriver() });
let admin: AdminApp;
let id = '';
const ran: Readonly<Record<string, unknown>>[] = [];

beforeAll(async () => {
  admin = defineAdmin({
    entities: [orders],
    db,
    actions: [
      {
        name: 'order.refund',
        permission: 'af_orders:write',
        entity: 'af_orders',
        input: t.object({
          reason: t.enum(['fraud', 'damaged']),
          notify: t.boolean.optional(),
          restock: t.boolean.default(true),
          partial: t.boolean,
          approved: t.boolean.nullable(),
          approver: t.string.nullable(),
          limit: t.number.nullable(),
          note: t.string.optional(),
        }),
        handle: async ({ input }) => {
          ran.push(input);
        },
      },
    ],
  });
  defineRoles({
    ...previousRoles,
    refunder: { grants: ['admin:read', 'admin:write', 'af_orders:read', 'af_orders:write'] },
  });
  id = (await db.orders.insert({ title: 'A' })).id;
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const ask = (path: string, form?: Readonly<Record<string, unknown>>) =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-r', roles: ['refunder'] }), tz: 'UTC', locale: 'en' }),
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
      const html =
        response.kind === 'document'
          ? await renderComponent(() => response.body, {}, 'apps/admin/app/admin/page.tsx')
          : '';
      return { response, html };
    },
  );

const drawn = async () =>
  browserForm((await ask(`/admin/af_orders/${id}?action=order.refund`)).html);

describe('unit · an action form nobody filled in', () => {
  test('a required choice is asked for, never answered by its first option', async () => {
    const form = await drawn();
    expect(form.blocked).toEqual(['input.reason']);
    expect(Object.hasOwn(form.entries, 'input.reason')).toBe(false);
    ran.length = 0;
    const refused = await ask(`/admin/af_orders/${id}`, form.entries);
    expect(refused.response.kind === 'document' ? refused.response.status : 0).toBe(422);
    expect(ran).toEqual([]);
  });

  test('the rest arrive absent, at their default, or null — and `false` only from a plain box', async () => {
    ran.length = 0;
    const form = await drawn();
    const done = await ask(`/admin/af_orders/${id}`, { ...form.entries, 'input.reason': 'fraud' });
    expect(done.response.kind).toBe('redirect');
    expect(ran).toEqual([
      {
        id,
        reason: 'fraud',
        restock: true,
        partial: false,
        approved: null,
        approver: null,
        limit: null,
      },
    ]);
  });

  test('each of the three answers of an optional boolean can be given', async () => {
    for (const [said, meant] of [
      ['true', true],
      ['false', false],
    ] as const) {
      ran.length = 0;
      const form = await drawn();
      const post = { ...form.entries, 'input.reason': 'fraud', 'input.notify': said };
      expect((await ask(`/admin/af_orders/${id}`, post)).response.kind).toBe('redirect');
      expect(ran[0]?.['notify']).toBe(meant);
    }
  });
});
