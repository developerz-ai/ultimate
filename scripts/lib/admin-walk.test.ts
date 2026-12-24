// The walk against the REAL admin, its form rendered and its post decoded by the package itself. The
// fake app of `scaffold-admin-fixture.ts` answers what we think the admin does; a scaffold that
// gained a timestamp column was red in CI alone, since nothing here had ever drawn a date box.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  clearRegistry,
  database,
  date,
  entity,
  integer,
  memoryDriver,
  money,
  text,
  timestamp,
  uuid,
} from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { filledForm, walkAdmin } from './admin-walk';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('../../packages/admin/src/admin');
const { adminRouteMatch } = await import('../../packages/admin/src/routes');

const roles = roleDefinitions();
const permissions = knownPermissions();
const sites = permissionDeclarationSites();

const rows = entity('smoke_resources', {
  columns: {
    id: uuid().primaryKey(),
    title: text({ max: 200 }),
    price: money(),
    seats: integer().nullable(),
    startsOn: date().nullable(),
    // What the generated slice declares: null while the row is on the list.
    archivedAt: timestamp().nullable().default(null),
  },
});
const db = database({ rows }, { driver: memoryDriver() });
const admin = defineAdmin({ entities: [rows], db });

beforeAll(() => {
  defineRoles({
    ...roles,
    walker: {
      grants: [
        'admin:read',
        'admin:write',
        'admin:destroy',
        ...['read', 'write', 'delete'].map((verb) => `smoke_resources:${verb}`),
      ],
    },
  });
});
afterAll(() => {
  defineRoles(roles);
  restorePermissions(permissions, sites);
  clearRegistry();
});

const WALK = { base: 'http://localhost:4000', resource: 'smoke_resources', roleCookie: 'role' };

/** The mounted admin, answering over HTTP as a host does, to an operator nowhere near UTC. */
const serve =
  (onCreated: (row: Readonly<Record<string, unknown>>) => void) =>
  async (url: string, init?: RequestInit): Promise<Response> => {
    const member = new Headers(init?.headers).get('cookie')?.endsWith('=member') === true;
    if (member) return new Response('', { status: 403 });
    const actor = userActor({ id: 'u-walk', roles: ['walker'], tz: 'America/New_York' });
    return runWithContext(ctxOf({ actor, tz: 'America/New_York', locale: 'en' }), async () => {
      const { pathname } = new URL(url);
      const found = adminRouteMatch(admin, pathname);
      if (found === null) return new Response('', { status: 404 });
      const form =
        init?.method === 'POST' ? Object.fromEntries(new URLSearchParams(String(init.body))) : null;
      const answer = await found.route.respond({
        ctx: await admin.requestCtx(new Request(url)),
        params: found.params,
        url,
        method: form === null ? 'GET' : 'POST',
        form,
      });
      if (answer.kind === 'redirect') {
        const id = answer.location.split('/').at(-1) ?? '';
        if (pathname.endsWith('/new')) onCreated({ ...(await db.rows.where({ id }).one()) });
        return new Response(null, { status: 303, headers: { location: answer.location } });
      }
      const html = await renderComponent(() => answer.body, {}, 'apps/admin/app/admin/page.tsx');
      return new Response(html, { status: answer.status });
    });
  };

describe('unit · the walk over the real admin', () => {
  test('every step passes, and an instant is stored as the UTC its box says it is', async () => {
    const created: Readonly<Record<string, unknown>>[] = [];
    const steps = await walkAdmin(
      WALK,
      serve((row) => created.push(row)),
    );
    expect(steps.filter((step) => !step.ok).map((step) => [step.name, step.got])).toEqual([]);
    expect(created).toHaveLength(1);
    // Typed as 03:04 beside a box marked UTC: 03:04 UTC, though this operator reads New York time.
    expect(created[0]?.['archivedAt']).toEqual(new Date('2026-01-02T03:04:00.000Z'));
    expect(created[0]?.['startsOn']).toBe('2026-01-02');
  });
});

describe('unit · a control is filled with what its type can hold', () => {
  const fieldsOf = (...inputs: readonly string[]) => {
    const form = filledForm(`<form method="post" action="/x">${inputs.join('')}</form>`);
    return Object.fromEntries(form?.fields ?? []);
  };

  test('each typed box gets its own spelling, and text is what is left', () => {
    expect(
      fieldsOf(
        '<input name="at" type="datetime-local">',
        '<input name="on" type="date">',
        '<input name="n" type="number">',
        '<input name="qty" type="text" inputmode="numeric">',
        '<input name="site" type="url">',
        '<input name="title" type="text">',
        '<input name="bare">',
      ),
    ).toEqual({
      at: '2026-01-02T03:04',
      on: '2026-01-02',
      n: '100',
      qty: '100',
      site: 'https://example.com/smoke',
      title: 'smoke row',
      bare: 'smoke row',
    });
  });
});
