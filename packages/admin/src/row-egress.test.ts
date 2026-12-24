// Every way a row leaves the admin, over one row holding a canary in a `sensitive` column, a
// `hidden` one, both at once and a sealed one: screens, MCP answers, an action's own answer, search,
// labels, cursors, the audit log and a refusal. None carries a canary, and each still carries the row.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, json, memoryDriver, text, uuid } from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import { memoryAuditLog } from './audit';
import { staticAuthz } from './authz';
import { browserForm } from './browser-form-fixture';
import { adminCreate, adminDestroy, adminUpdate, type CrudCtx } from './crud';
import { type AdminToolResult, callAdminTool, type McpInput } from './mcp-dispatch';
import { confirmationToken } from './permissions';
import type { AdminRepo, AdminRow, AdminSearchQuery } from './registry';
import { adminResource } from './resource';
import { adminSearch } from './search';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

/** A schema that quotes what it refuses — an app's own may, where the framework's never does. */
const quoting: StandardSchemaV1<unknown, unknown> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) =>
      typeof value === 'object' && value !== null && 'bad' in value && refusing
        ? { issues: [{ message: `cannot hold ${JSON.stringify(value)}` }] }
        : { value },
  },
};
let refusing = false;

const badges = entity('eg_badges', {
  columns: { id: uuid().primaryKey(), email: text({ max: 80 }), colour: text({ max: 20 }) },
});
const members = entity('eg_members', {
  columns: {
    id: uuid().primaryKey(),
    name: text({ max: 80 }).searchable(),
    ssn: text({ max: 40 }).searchable(),
    score: text({ max: 40 }),
    both: text({ max: 40 }).nullable(),
    extra: json(quoting).nullable(),
    vault: text({ max: 40 }).sealed().nullable(),
    badgeId: uuid()
      .references(() => badges.id)
      .nullable(),
  },
});

const FIELDS = {
  ssn: { sensitive: true },
  score: { hidden: true },
  both: { sensitive: true, hidden: true },
  extra: { hidden: true },
  vault: { hidden: true },
} as const;

const values = (n: number) => ({
  name: `Ann ${String(n)}`,
  ssn: `CANARY-SSN-${String(n)}`,
  score: `CANARY-SCORE-${String(n)}`,
  both: `CANARY-BOTH-${String(n)}`,
  vault: `CANARY-VAULT-${String(n)}`,
});

const db = database({ badges, members }, { driver: memoryDriver() });
let admin: AdminApp;
let sorted: AdminApp;
let id = '';

const rowById = async (given: unknown): Promise<AdminRow | null> =>
  db.members.where({ id: String(given) }).one();

beforeAll(() => {
  defineRoles({
    ...previousRoles,
    warden: {
      grants: [
        'admin:read',
        'admin:write',
        'admin:destroy',
        ...['eg_members', 'eg_badges'].flatMap((name) => [
          `${name}:read`,
          `${name}:write`,
          `${name}:delete`,
        ]),
      ],
    },
  });
  const action = (name: string, handle: (id: string) => Promise<unknown>) => ({
    name,
    permission: 'eg_members:write',
    entity: 'eg_members',
    batch: true as const,
    handle: ({ input }: { input: Readonly<Record<string, unknown>> }) =>
      handle(String(input['id'])),
  });
  const actions = [
    action('member.touch', (one) => rowById(one)),
    action('member.export', async () => ({
      rows: await db.members.all(),
      latest: { row: { ...(await rowById(id)), url: '/files/1' } },
      count: 2,
    })),
  ];
  admin = defineAdmin({
    entities: [badges, members],
    db,
    resources: {
      eg_badges: { fields: { email: { sensitive: true } } },
      // A sensitive column named as a list column on purpose: drawn as a mark, never as its value.
      eg_members: { fields: FIELDS, listFields: ['name', 'ssn', 'badgeId'], pageSize: 1 },
    },
    actions,
  });
  sorted = defineAdmin({
    basePath: '/sorted',
    entities: [members],
    db,
    resources: {
      eg_members: {
        fields: FIELDS,
        pageSize: 1,
        defaultSort: { field: 'score', direction: 'asc' },
      },
    },
  });
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

beforeEach(async () => {
  refusing = false;
  for (const row of await db.members.all()) await db.members.delete(row.id);
  for (const row of await db.badges.all()) await db.badges.delete(row.id);
  const badge = await db.badges.insert({ email: 'CANARY-EMAIL', colour: 'blue' });
  id = (await db.members.insert({ ...values(1), badgeId: badge.id })).id;
  await db.members.insert(values(2));
});

const as = <T>(run: () => Promise<T>): Promise<T> =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-w', roles: ['warden'] }), tz: 'UTC', locale: 'en' }),
    run,
  );

const crudCtx = (): Promise<CrudCtx> => admin.requestCtx(new Request('http://localhost/admin'));

const screen = (path: string, form?: Readonly<Record<string, unknown>>) =>
  as(async () => {
    const url = `http://localhost${path}`;
    const matched = adminRouteMatch(admin, new URL(url).pathname);
    if (matched === null) return expect.unreachable(`no admin route matches ${path}`);
    const response = await matched.route.respond({
      ctx: await crudCtx(),
      params: matched.params,
      url,
      method: form === undefined ? 'GET' : 'POST',
      form: form ?? null,
    });
    if (response.kind !== 'document') return expect.unreachable('expected a page');
    const html = await renderComponent(() => response.body, {}, 'apps/admin/app/admin/page.tsx');
    return { status: response.status, html };
  });

const tool = (
  name: string,
  input: McpInput = {},
  app: AdminApp = admin,
): Promise<AdminToolResult> => as(async () => callAdminTool(app, await crudCtx(), name, input));

const dataOf = (result: AdminToolResult): unknown =>
  result.ok ? result.data : expect.unreachable(`${result.error}: ${result.reason}`);

/** A cursor is base64 anyone may read: what it carries is on the wire in the clear. */
const readable = (bytes: string): string =>
  bytes.replace(/[A-Za-z0-9_-]{24,}/g, (word) => {
    try {
      return `${word} ${atob(word.replaceAll('-', '+').replaceAll('_', '/'))}`;
    } catch {
      return word;
    }
  });

const clean = (out: unknown, carries = 'Ann 1'): string => {
  const bytes = readable(typeof out === 'string' ? out : JSON.stringify(out));
  expect(bytes).toContain(carries);
  expect(bytes).not.toContain('CANARY');
  return bytes;
};

describe('unit · screens', () => {
  test('the list, its declared sensitive column included, is a mark', async () => {
    const page = await screen('/admin/eg_members');
    expect(clean(page.html, 'Ann')).toContain('[redacted]');
  });

  test('the detail page and the edit form', async () => {
    clean((await screen(`/admin/eg_members/${id}`)).html);
    clean((await screen(`/admin/eg_members/${id}/edit`)).html);
  });

  test('a refused edit, and an edit over a changed row', async () => {
    const path = `/admin/eg_members/${id}/edit`;
    const { entries } = await browserForm((await screen(path)).html);
    const refused = await screen(path, { ...entries, name: 'x'.repeat(200) });
    expect(refused.status).toBe(422);
    clean(refused.html, 'xxx');
    await db.members.update(id, { name: 'Ann 1 b' });
    const stale = await screen(path, { ...entries, name: 'Mine' });
    expect(stale.status).toBe(409);
    clean(stale.html, 'Mine');
  });

  test('a stored value its own schema now refuses is named by column, never quoted', async () => {
    await db.members.update(id, { extra: { bad: 'CANARY-EXTRA' } });
    const path = `/admin/eg_members/${id}/edit`;
    const { entries } = await browserForm((await screen(path)).html);
    refusing = true;
    const refused = await screen(path, { ...entries, name: 'Ann 1 c' });
    expect(refused.status).toBe(422);
    clean(refused.html, 'extra');
    const over = await tool('admin.eg_members.update', { id, name: 'Ann 1 d' });
    expect(over).toMatchObject({ ok: false, error: 'X_ADMIN_INVALID' });
    clean(over, 'extra');
  });

  test('a target whose only name is sensitive is shown by its id: label, picker and lookup', async () => {
    const badge = (await db.badges.all())[0]?.id ?? '';
    clean((await screen('/admin/eg_members')).html, badge);
    clean((await screen(`/admin/eg_members/${id}/edit`)).html, badge);
    clean((await screen('/admin/eg_badges/lookup')).html, badge);
    clean((await screen('/admin/eg_badges')).html, badge);
  });
});

describe('unit · MCP', () => {
  test('list and read: a sensitive column is a mark, a hidden one is not there', async () => {
    const page = dataOf(await tool('admin.eg_members.list', { limit: 5 })) as {
      rows: AdminRow[];
    };
    clean(page);
    expect(page.rows).toHaveLength(2);
    const row = dataOf(await tool('admin.eg_members.read', { id })) as AdminRow;
    clean(row);
    expect(row).toMatchObject({ id, name: 'Ann 1', ssn: '[redacted]' });
    for (const gone of ['score', 'both', 'extra', 'vault']) {
      expect(Object.hasOwn(row, gone)).toBe(false);
    }
  });

  test('the row an update answers with', async () => {
    const row = dataOf(await tool('admin.eg_members.update', { id, name: 'Ann 1 z' }));
    clean(row, 'Ann 1 z');
  });

  test('a page sorted by a hidden column carries no value in its cursor, and still pages', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const answer = dataOf(
        await tool('admin.eg_members.list', cursor === undefined ? {} : { cursor }, sorted),
      ) as { rows: AdminRow[]; nextCursor: string | null; prevCursor: string | null };
      clean(answer, 'Ann');
      seen.push(...answer.rows.map((row) => String(row['name'])));
      if (answer.nextCursor === null) break;
      cursor = answer.nextCursor;
    }
    expect(seen).toEqual(['Ann 1', 'Ann 2']);
  });

  test('an action answering with its rows, one or many, nested or not, and as a batch', async () => {
    const one = dataOf(await tool('admin.action.member.touch', { id }));
    clean(one);
    expect(one).toMatchObject({ id, ssn: '[redacted]' });
    const many = dataOf(await tool('admin.action.member.export', { id })) as {
      rows: AdminRow[];
      latest: { row: AdminRow };
      count: number;
    };
    clean(many);
    // What the handler computed is its own to answer with.
    expect(many.count).toBe(2);
    expect(many.latest.row['url']).toBe('/files/1');
    const batch = dataOf(await tool('admin.action.member.touch', { ids: [id] }));
    expect(batch).toMatchObject({ done: 1 });
    expect(JSON.stringify(batch)).not.toContain('CANARY');
  });

  test('search', async () => {
    clean(dataOf(await tool('admin.search', { term: 'ann' })));
    for (const term of ['CANARY-SSN-1', 'CANARY-SCORE-1', 'CANARY-EMAIL']) {
      expect(dataOf(await tool('admin.search', { term }))).toMatchObject({ hits: [] });
    }
  });
});

describe('unit · the audit log', () => {
  test('a create, an update and a delete each say a masked column changed, never to what', async () => {
    const log = memoryAuditLog();
    const ctx: CrudCtx = { ...(await as(crudCtx)), audit: log };
    const resource = admin.resource('eg_members');
    await as(async () => {
      await adminCreate(resource, ctx, { ...values(3), badgeId: null });
      await adminUpdate(resource, ctx, id, { ssn: 'CANARY-NEXT' });
      await adminDestroy(resource, ctx, id, confirmationToken('eg_members', id));
    });
    const entries = await log.entries({ changes: true });
    clean(entries);
    const deleted = entries.find((entry) => entry.operation === 'delete');
    for (const field of ['ssn', 'score', 'both']) {
      expect(deleted?.diff.find((one) => one.field === field)?.before).toBe('[redacted]');
    }
  });

  test('a hand-written repo handing back a hidden sealed value, or a property no column declares', async () => {
    const row = { id, ...values(1), derived: 'CANARY-DERIVED' };
    const repo: AdminRepo<AdminRow> = {
      list: async () => [row],
      find: async () => row,
      create: () => expect.unreachable('no create here'),
      update: async () => row,
      destroy: async () => undefined,
    };
    const log = memoryAuditLog();
    const ctx: CrudCtx = {
      actor: { id: 'u_1' },
      authz: staticAuthz(['admin:destroy', 'eg_members:delete']),
      audit: log,
      requestId: 'r',
    };
    const resource = adminResource(members, { repo, fields: FIELDS });
    const done = await adminDestroy(resource, ctx, id, confirmationToken('eg_members', id));
    expect(done.ok).toBe(true);
    clean(await log.entries());
  });

  test('an entry written in the clear before the column was marked is drawn masked', async () => {
    const actor = { id: 'u-old', orgId: undefined };
    await admin.audit.append({
      requestId: 'old',
      actor: { id: actor.id },
      operation: 'update',
      kind: 'operation',
      entity: 'eg_members',
      entityId: id,
      permission: 'eg_members:write',
      outcome: 'allowed',
      reason: 'admin.policy.granted',
      diff: [
        { field: 'score', before: 'CANARY-OLD', after: 'CANARY-NEW' },
        { field: 'vault', before: 'CANARY-OLD', after: 'CANARY-NEW' },
      ],
    });
    expect(clean((await screen(`/admin/eg_members/${id}`)).html)).toContain('[redacted]');
  });
});

describe('unit · full-text search', () => {
  test('a vector built over a masked column is not asked: a hit would confirm its value', async () => {
    const asked: string[] = [];
    const base = admin.resource('eg_members');
    const repo: AdminRepo<AdminRow> = {
      list: async ({ where }) => {
        asked.push(...(where ?? []).map((one) => one.field));
        return [];
      },
      find: async () => null,
      create: () => expect.unreachable('no create here'),
      update: () => expect.unreachable('no update here'),
      destroy: () => expect.unreachable('no delete here'),
      search: async ({ term }: AdminSearchQuery) => {
        asked.push(`vector:${term}`);
        return [];
      },
    };
    const ctx = await as(crudCtx);
    const marked = { ...base, repo } as typeof base;
    await adminSearch({ term: 'x', resources: [marked], ctx });
    expect(asked).toEqual(['name']);
    // The same vector over columns that are all shown is.
    asked.length = 0;
    const open = adminResource(members, { repo }) as typeof base;
    await adminSearch({ term: 'x', resources: [open], ctx });
    expect(asked[0]).toBe('vector:x');
  });
});
