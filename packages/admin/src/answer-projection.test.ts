// An action's answer over MCP, cut by the entity each row in it BELONGS to: the one its `output`
// schema names, else the one whose columns it carries, else — for a row with the key alone in
// common — the action's own. Real entities, real rows, through the tool an agent calls.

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
import { defineAdmin } from './admin';
import { shownAnswer } from './answer-projection';
import { callAdminTool } from './mcp-dispatch';
import type { AdminAction } from './registry';
import { adminResource } from './resource';

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const key = () => uuid().primaryKey();
const word = () => text({ max: 60 });

/** The action's own entity: it hides a `status` other entities show. */
const orders = entity('an_orders', {
  columns: { id: key(), title: word(), status: word(), customerId: uuid() },
});
const customers = entity('an_customers', {
  columns: {
    id: key(),
    name: word(),
    ssn: word(),
    risk: word(),
    vault: word().sealed().nullable(),
  },
});
const shipments = entity('an_shipments', {
  columns: { id: key(), carrier: word(), status: word() },
});
/** Two columns every other row also has, one of them sensitive HERE. */
const people = entity('an_people', { columns: { id: key(), title: word() } });
/** Not a resource of the admin: nothing is declared about it but what the entity seals. */
const outsiders = entity('an_outsiders', {
  columns: { id: key(), nick: word(), vault: word().sealed().nullable() },
});

const db = database({ customers, orders, shipments, people }, { driver: memoryDriver() });

const CUSTOMER = { name: 'Ann', ssn: 'CANARY-SSN', risk: 'CANARY-RISK', vault: 'CANARY-VAULT' };
let customer: Readonly<Record<string, unknown>> = {};
let order: Readonly<Record<string, unknown>> = {};
let shipment: Readonly<Record<string, unknown>> = {};
let admin: AdminApp;

/** What the action under test answers with, and the schema it declares for it. */
let answer: () => unknown = () => null;

const act = (name: string, over: Partial<AdminAction> = {}): AdminAction => ({
  name,
  permission: 'an_orders:write',
  handle: async () => answer(),
  ...over,
});

beforeAll(async () => {
  admin = defineAdmin({
    entities: [orders, customers, shipments, people],
    db,
    resources: {
      an_orders: { fields: { status: { hidden: true } } },
      an_customers: { fields: { ssn: { sensitive: true }, risk: { hidden: true } } },
      an_people: { fields: { title: { sensitive: true } } },
    },
    actions: [
      act('order.any', { entity: 'an_orders' }),
      act('app.any'),
      act('order.declared', {
        entity: 'an_orders',
        output: t.object({
          customer: customers.$schema.nullable(),
          shipment: shipments.$schema,
          byId: t.record(t.array(customers.$schema)),
          either: t.union(customers.$schema, t.object({ gone: t.boolean })),
        }),
      }),
    ],
  });
  defineRoles({
    ...previousRoles,
    answerer: { grants: ['admin:read', 'admin:write', 'an_orders:read', 'an_orders:write'] },
  });
  customer = await db.customers.insert(CUSTOMER);
  order = await db.orders.insert({
    title: 'Order 1',
    status: 'CANARY-STATUS',
    customerId: String(customer['id']),
  });
  shipment = await db.shipments.insert({ carrier: 'Post', status: 'sent' });
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const ask = (action: string, says: () => unknown): Promise<unknown> => {
  answer = says;
  return runWithContext(
    ctxOf({ actor: userActor({ id: 'u-a', roles: ['answerer'] }), tz: 'UTC', locale: 'en' }),
    async () => {
      const ctx = await admin.requestCtx(new Request('http://localhost/admin'));
      const result = await callAdminTool(admin, ctx, `admin.action.${action}`, {});
      return result.ok ? result.data : expect.unreachable(`${result.error}: ${result.reason}`);
    },
  );
};

const cut = () => ({ id: customer['id'], name: 'Ann', ssn: '[redacted]' });

describe('unit · a row of ANOTHER entity in an action’s answer', () => {
  test('is cut by its own entity, nested in a row, in a list and at any depth', async () => {
    const data = await ask('order.any', () => ({
      ...order,
      customer,
      history: [{ at: 1, by: [customer] }],
    }));
    expect(data).toEqual({
      id: order['id'],
      title: 'Order 1',
      customerId: customer['id'],
      customer: cut(),
      history: [{ at: 1, by: [cut()] }],
    });
    expect(JSON.stringify(data)).not.toContain('CANARY');
  });

  test('is still that row with a property of the handler’s own beside its columns', async () => {
    const data = await ask('order.any', () => [{ ...customer, url: '/files/1' }]);
    expect(data).toEqual([{ ...cut(), url: '/files/1' }]);
  });

  test('is cut in the answer of an action that names no entity', async () => {
    expect(await ask('app.any', () => ({ rows: [customer], count: 1 }))).toEqual({
      rows: [cut()],
      count: 1,
    });
  });

  test('keeps what its own entity shows, whatever the action’s entity hides under that name', async () => {
    // `status` is hidden on an order and shown on a shipment, and this row is a shipment.
    expect(await ask('order.any', () => ({ shipment }))).toEqual({ shipment });
  });

  test('is not claimed by a smaller entity whose columns it happens to carry', async () => {
    // An order carries `id` and `title`, all an `an_people` row is; its `title` is sensitive THERE.
    const data = await ask('app.any', () => [order, { ...order, url: '/o/1' }]);
    expect(data).toEqual([
      { id: order['id'], title: 'Order 1', customerId: customer['id'] },
      { id: order['id'], title: 'Order 1', customerId: customer['id'], url: '/o/1' },
    ]);
  });
});

describe('unit · `output` says which entity a row is of', () => {
  test('so a row with columns left out is cut too: nullable, in a record, in a union', async () => {
    const part = { id: customer['id'], ssn: 'CANARY-SSN' };
    const whole = { ...customer };
    const data = await ask('order.declared', () => ({
      customer: part,
      shipment: { id: 'sh', status: 'sent' },
      byId: { a: [part, { ssn: 'CANARY-SSN' }] },
      either: whole,
    }));
    expect(data).toEqual({
      customer: { id: customer['id'], ssn: '[redacted]' },
      // Declared a shipment, so the order's hidden `status` says nothing about it.
      shipment: { id: 'sh', status: 'sent' },
      byId: { a: [{ id: customer['id'], ssn: '[redacted]' }, { ssn: '[redacted]' }] },
      either: cut(),
    });
  });

  test('and the other arm of a union is not that row', async () => {
    const data = await ask('order.declared', () => ({ either: { gone: true, ssn: 'mine' } }));
    expect(data).toEqual({ either: { gone: true, ssn: 'mine' } });
  });

  test('through an arm that only holds rows: a list, or word that there is none', () => {
    const output = t.union(t.array(customers.$schema), t.object({ gone: t.boolean }));
    const said = [{ ssn: 'CANARY-SSN' }];
    expect(shownAnswer(said, { resources: admin.resources, output })).toEqual([
      { ssn: '[redacted]' },
    ]);
  });

  test('an entity that is no resource of this admin loses its sealed columns, and nothing else', () => {
    const output = t.array(outsiders.$schema);
    const row = { id: 'o1', nick: 'Zed', vault: 'CANARY' };
    expect(shownAnswer([row], { resources: admin.resources, output })).toEqual([
      { id: 'o1', nick: 'Zed' },
    ]);
  });
});

describe('unit · where nothing says so', () => {
  test('a row of another entity with columns left out is the handler’s own answer', async () => {
    // The limit `wiki/Admin-Dashboard.md` states, and `output` above is the way past it.
    const part = { id: customer['id'], ssn: 'picked by the handler' };
    expect(await ask('order.any', () => ({ part }))).toEqual({ part });
  });

  test('two entities of the same columns are both asked, and the stricter answer stands', () => {
    const twin = (name: string) => entity(name, { columns: { id: key(), note: word() } });
    const [a, b] = [twin('an_twin_a'), twin('an_twin_b')];
    const resources = [
      adminResource(a),
      adminResource(b, { fields: { note: { sensitive: true } } }),
    ];
    expect(shownAnswer({ id: '1', note: 'n' }, { resources })).toEqual({
      id: '1',
      note: '[redacted]',
    });
  });

  test('a row that may be the action’s own is cut as one, though it reads like another', () => {
    // `{ id, title }` is every column of `an_people` AND part of a widget that marks `title`.
    const widgets = entity('an_widgets', { columns: { id: key(), title: word(), size: word() } });
    const plain = adminResource(entity('an_plain', { columns: { id: key(), title: word() } }));
    const own = adminResource(widgets, { fields: { title: { sensitive: true } } });
    const said = { id: '1', title: 'T' };
    expect(shownAnswer(said, { resources: [plain, own], own })).toEqual({
      id: '1',
      title: '[redacted]',
    });
    expect(shownAnswer(said, { resources: [plain, own] })).toEqual(said);
  });
});

describe('unit · the action’s own rows, and values that are not plain rows', () => {
  const persons = entity('an_persons', {
    columns: {
      id: key(),
      name: word(),
      ssn: word().nullable(),
      status: word(),
      level: word().nullable(),
      vault: word().sealed().nullable(),
    },
  });
  const own = adminResource(persons, {
    fields: { ssn: { sensitive: true }, status: { hidden: true }, level: { hidden: true } },
  });
  const row = { id: 'p1', name: 'Ann', ssn: 'S', status: 'T', level: 'L', vault: 'V' };
  const shown = (said: unknown): unknown => shownAnswer(said, { resources: [own], own });

  test('a row of its own is any object with its key, wherever it sits; the rest is the app’s', () => {
    const answer = shown({ status: 'queued', made: [row], by: { ssn: 'mine' } });
    expect(answer).toEqual({
      status: 'queued',
      made: [{ id: 'p1', name: 'Ann', ssn: '[redacted]' }],
      by: { ssn: 'mine' },
    });
  });

  test('a value JSON spells itself is left whole, and one that spells a row is still cut', () => {
    const at = new Date('2026-01-01T00:00:00.000Z');
    const link = new URL('https://example.test/a');
    class Person {
      toJSON(): unknown {
        return row;
      }
    }
    expect(shown({ id: 'p1', at, link, who: new Person() })).toEqual({
      id: 'p1',
      at,
      link,
      who: { id: 'p1', name: 'Ann', ssn: '[redacted]' },
    });
  });

  test('an own `__proto__` key is one more property: kept, cut, and never the copy’s prototype', () => {
    const parsed: unknown = JSON.parse(
      `{"count":1,"__proto__":{"admin":true,"by":${JSON.stringify(row)}}}`,
    );
    const data = shown(parsed) as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(['count', '__proto__']);
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(data['admin']).toBeUndefined();
    expect(JSON.stringify(data)).toContain('"__proto__":{"admin":true');
    expect(JSON.stringify(data)).toContain('[redacted]');
    expect(JSON.stringify(data)).not.toContain('CANARY');
  });

  test('an answer that holds itself ends', () => {
    const loop: Record<string, unknown> = { ...row };
    loop['self'] = loop;
    const cut = shown(loop) as Record<string, unknown>;
    expect(cut['ssn']).toBe('[redacted]');
    expect(cut['self']).toBe(cut);
  });

  test('scalars, null and nothing pass through', () => {
    for (const plain of [null, undefined, 3, 'done', true]) {
      expect(shown(plain)).toBe(plain);
    }
  });
});
