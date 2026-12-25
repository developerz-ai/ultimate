// The edit form as a BROWSER submits it, for every widget: a column the operator did not touch is
// never written and never in the audit diff, whatever it holds — null, empty, several lines, a
// value its list no longer offers, a row they may not see — and null stays one choice away.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import {
  arrayOf,
  bigint,
  boolean,
  clearRegistry,
  database,
  date,
  decimal,
  entity,
  enumerated,
  integer,
  json,
  locale,
  memoryDriver,
  money,
  text,
  timestamp,
  tz,
  uuid,
} from '@ultimat3/entity';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import { browserForm } from './browser-form-fixture';
import type { AdminRow } from './registry';
import type { AdminRouteResponse } from './screen-frame';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

/** Any JSON: the column under test is the control's, not a schema's. */
const anyJson: StandardSchemaV1<unknown, unknown> = {
  '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
};

const agents = entity('ut_agents', {
  columns: { id: uuid().primaryKey(), name: text({ max: 80 }), region: text({ max: 10 }) },
});
const plans = entity('ut_plans', {
  columns: { id: integer().primaryKey(), name: text({ max: 80 }) },
});
const tickets = entity('ut_tickets', {
  columns: {
    id: uuid().primaryKey(),
    title: text({ max: 80 }),
    line: text({ max: 200 }).nullable(),
    prose: text().nullable(),
    code: text({ max: 20 }).default(''),
    qty: integer().nullable(),
    serial: bigint().nullable(),
    rate: decimal({ precision: 10, scale: 2 }).nullable(),
    active: boolean(),
    consent: boolean().nullable(),
    reason: enumerated(['fraud', 'damaged', 'other']).nullable(),
    stage: enumerated(['draft', 'live']),
    zone: tz(['UTC', 'Europe/Madrid']).nullable(),
    lang: locale(['en', 'es']).nullable(),
    runsIn: text({ max: 60 }).nullable(),
    speaks: text({ max: 20 }).nullable(),
    dueOn: date().nullable(),
    seenAt: timestamp().nullable(),
    meta: json(anyJson).nullable(),
    tags: arrayOf(text()).nullable(),
    total: money().nullable(),
    file: text({ max: 200 }).nullable(),
    agentId: uuid()
      .references(() => agents.id)
      .nullable(),
    planId: integer()
      .references(() => plans.id)
      .nullable(),
    legacyPlanId: integer()
      .references(() => plans.id)
      .nullable(),
  },
});

const db = database({ agents, plans, tickets }, { driver: memoryDriver() });
let admin: AdminApp;
let hiddenAgent = '';

beforeAll(async () => {
  admin = defineAdmin({
    entities: [agents, plans, tickets],
    db,
    resources: {
      // The operator sees the EU's agents only; a ticket may be held by anyone's.
      ut_agents: { rows: () => [{ field: 'region', op: 'eq', value: 'eu' }] },
      ut_tickets: {
        fields: {
          runsIn: { type: 'timezone' },
          speaks: { type: 'locale' },
          file: { type: 'file' },
          // Too narrow for a picker: typed by id.
          legacyPlanId: { widget: 'text-input' },
        },
      },
    },
  });
  defineRoles({
    ...previousRoles,
    clerk: {
      grants: [
        'admin:read',
        'admin:write',
        'ut_tickets:read',
        'ut_tickets:write',
        'ut_agents:read',
        'ut_plans:read',
      ],
    },
  });
  await db.agents.insert({ name: 'Eva', region: 'eu' });
  hiddenAgent = (await db.agents.insert({ name: 'Uma', region: 'us' })).id;
  for (const id of [1, 7]) await db.plans.insert({ id, name: `Plan ${String(id)}` });
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

type Form = Readonly<Record<string, unknown>>;

const respond = (
  path: string,
  form?: Form,
): Promise<{ readonly response: AdminRouteResponse; readonly html: string }> =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-clerk', roles: ['clerk'] }), tz: 'UTC', locale: 'en' }),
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

const editPath = (id: string): string => `/admin/ut_tickets/${id}/edit`;
const stored = async (id: string): Promise<AdminRow> => {
  const row = await db.tickets.where({ id }).one();
  if (row === null) return expect.unreachable('the row is gone');
  return { ...row };
};

/** GET the edit form, change what `change` names, submit it as a browser does. */
const editAs = async (id: string, change: Readonly<Record<string, string>>) => {
  const drawn = await browserForm((await respond(editPath(id))).html);
  expect(drawn.blocked).toEqual([]);
  const answer = await respond(editPath(id), { ...drawn.entries, ...change });
  const [entry] = await admin.audit.entries({ entityId: id, changes: true, limit: 1 });
  return { ...answer, diff: (entry?.diff ?? []).map((one) => one.field) };
};

const REQUIRED = { title: 'A', active: false, stage: 'live' } as const;

/** One row per kind of stored value a control cannot be trusted to hand back by itself. */
const ROWS: Readonly<Record<string, () => Readonly<Record<string, unknown>>>> = {
  'every nullable column null': () => ({ ...REQUIRED }),
  'every column holding a value': () => ({
    title: 'A',
    active: true,
    stage: 'draft',
    line: 'one line',
    prose: 'line 1\nline 2\n\nline 4',
    code: 'C-1',
    qty: 12,
    serial: '9007199254740993',
    rate: '10.50',
    consent: false,
    reason: 'other',
    zone: 'Europe/Madrid',
    lang: 'es',
    runsIn: 'Asia/Tokyo',
    speaks: 'en',
    dueOn: '2026-03-01',
    seenAt: new Date('2026-03-01T10:20:45.123Z'),
    meta: { b: [1, 'two'], a: 'x\ny' },
    tags: ['a', 'b,c'],
    total: { minor: 1999, currency: 'EUR' },
    file: 'files/2026/report.pdf',
    agentId: null,
    planId: 7,
    legacyPlanId: 7,
  }),
  'values a control cannot show as they are': () => ({
    ...REQUIRED,
    // Several lines in a one-line column, a leading break, a stored CRLF, and an empty string.
    line: 'Main St 1\nFloor 2',
    prose: '\nleading break\r\nand a stored CRLF',
    qty: 0,
    consent: true,
    // Aliases and tags the runtime's own lists do not carry.
    runsIn: 'US/Eastern',
    speaks: 'tlh',
    seenAt: new Date('0009-01-02T03:04:05.006Z'),
    meta: [],
    tags: [],
    // $0.000002: without its scale the same digits are two cents.
    total: { minor: 2, currency: 'USD', scale: 6 },
    file: '',
    agentId: hiddenAgent,
    legacyPlanId: 404,
  }),
};

describe('unit · an untouched column is not written', () => {
  for (const [name, values] of Object.entries(ROWS)) {
    test(`${name}: a title-only edit changes the title alone`, async () => {
      const { id } = await db.tickets.insert(values() as never);
      const before = await stored(id);
      const { response, diff } = await editAs(id, { title: 'B' });
      expect(response.kind).toBe('redirect');
      expect(await stored(id)).toEqual({ ...before, title: 'B' });
      expect(diff).toEqual(['title']);
    });
  }

  test('saving with nothing changed writes nothing at all', async () => {
    const { id } = await db.tickets.insert(ROWS['every column holding a value']?.() as never);
    const before = await stored(id);
    const { response, diff } = await editAs(id, {});
    expect(response.kind).toBe('redirect');
    expect(await stored(id)).toEqual(before);
    expect(diff).toEqual([]);
  });
});

describe('unit · one touched column is the one written', () => {
  const NULLED = [
    'line',
    'prose',
    'qty',
    'serial',
    'rate',
    'consent',
    'reason',
    'zone',
    'lang',
    'runsIn',
    'speaks',
    'dueOn',
    'seenAt',
    'meta',
    'tags',
    'total',
    'file',
    'planId',
    'legacyPlanId',
  ];
  for (const column of NULLED) {
    test(`${column} is set back to null from the form`, async () => {
      const { id } = await db.tickets.insert(ROWS['every column holding a value']?.() as never);
      const before = await stored(id);
      const page = (await respond(editPath(id))).html;
      // The control offers it: a select with no empty option has no way to say "none".
      const select = new RegExp(`<select[^>]*name="${column}"[^>]*>(.*?)</select>`).exec(page);
      if (select !== null) expect(select[1]).toContain('<option value=""');
      const { response, diff } = await editAs(id, { [column]: '' });
      expect(response.kind).toBe('redirect');
      expect(await stored(id)).toEqual({ ...before, [column]: null });
      expect(diff).toEqual([column]);
    });
  }

  const TYPED: readonly (readonly [string, string, unknown])[] = [
    ['line', 'two\r\nlines', 'two\nlines'],
    ['prose', 'p1\r\n\r\np2', 'p1\n\np2'],
    ['qty', '7', 7],
    ['consent', 'true', true],
    ['consent', 'false', false],
    ['reason', 'damaged', 'damaged'],
    ['zone', 'UTC', 'UTC'],
    ['runsIn', 'Europe/Madrid', 'Europe/Madrid'],
    ['dueOn', '2026-12-31', '2026-12-31'],
    ['seenAt', '2026-05-05T05:05', new Date('2026-05-05T05:05:00.000Z')],
    ['meta', '{"a":1}', { a: 1 }],
    ['tags', '["x"]', ['x']],
    ['file', 'files/new.pdf', 'files/new.pdf'],
    ['planId', '7', 7],
    ['legacyPlanId', '1', 1],
  ];
  for (const [column, value, expected] of TYPED) {
    test(`${column} goes from null to ${JSON.stringify(value)}, and nothing else moves`, async () => {
      const { id } = await db.tickets.insert(REQUIRED);
      const before = await stored(id);
      const { response, diff } = await editAs(id, { [column]: value });
      expect(response.kind).toBe('redirect');
      expect(await stored(id)).toEqual({ ...before, [column]: expected });
      expect(diff).toEqual([column]);
    });
  }

  test('an amount is changed at the scale it is stored at, and read at it', async () => {
    const total = { minor: 2, currency: 'USD', scale: 6 };
    const { id } = await db.tickets.insert({ ...REQUIRED, total });
    const before = await stored(id);
    const detail = (await respond(`/admin/ut_tickets/${id}`)).html;
    expect(detail).toContain('0.000002');
    expect(detail).not.toContain('0.02<');
    await editAs(id, { total: '0.000003' });
    expect(await stored(id)).toEqual({ ...before, total: { ...total, minor: 3 } });
  });

  test('a required box is unticked, and `false` is a value the browser lets through', async () => {
    const { id } = await db.tickets.insert({ ...REQUIRED, active: true });
    const drawn = await browserForm((await respond(editPath(id))).html);
    const { active: _ticked, ...rest } = drawn.entries;
    expect(_ticked).toBeString();
    expect((await respond(editPath(id), rest)).response.kind).toBe('redirect');
    expect((await stored(id))['active']).toBe(false);
  });
});

describe('unit · a create form', () => {
  const NEW = '/admin/ut_tickets/new';
  const newest = async (title: string): Promise<AdminRow> => {
    const row = await db.tickets.where({ title }).one();
    if (row === null) return expect.unreachable('nothing was created');
    return { ...row };
  };

  test('a required choice nobody made stops the submit, and is refused without a browser', async () => {
    const drawn = await browserForm((await respond(NEW)).html);
    expect(drawn.blocked).toEqual(['title', 'stage']);
    expect(Object.hasOwn(drawn.entries, 'stage')).toBe(false);
    const { response } = await respond(NEW, { ...drawn.entries, title: 'No stage' });
    expect(response.kind === 'document' ? response.status : 0).toBe(422);
    expect(await db.tickets.where({ title: 'No stage' }).one()).toBeNull();
  });

  test('what was not touched is null, or the column’s own default', async () => {
    const drawn = await browserForm((await respond(NEW)).html);
    const { response } = await respond(NEW, { ...drawn.entries, title: 'Fresh', stage: 'draft' });
    expect(response.kind).toBe('redirect');
    const { id: _id, ...row } = await newest('Fresh');
    const { id: _other, ...bare } = await stored(
      (await db.tickets.insert({ title: 'Bare', stage: 'draft', active: false })).id,
    );
    expect(row).toEqual({ ...bare, title: 'Fresh' });
  });

  test('an integer reference is stored as the number it is', async () => {
    const drawn = await browserForm((await respond(NEW)).html);
    const form = { ...drawn.entries, title: 'Planned', stage: 'draft', planId: '7' };
    expect((await respond(NEW, form)).response.kind).toBe('redirect');
    expect((await newest('Planned'))['planId']).toBe(7);
  });
});

describe('unit · a refused post', () => {
  test('draws again what was typed, and what was not touched stays untouched', async () => {
    const { id } = await db.tickets.insert(ROWS['every column holding a value']?.() as never);
    const before = await stored(id);
    const drawn = await browserForm((await respond(editPath(id))).html);
    const bad = { qty: 'twelve', total: '19,99', reason: 'fraud' };
    const refused = await respond(editPath(id), { ...drawn.entries, ...bad });
    expect(refused.response.kind === 'document' ? refused.response.status : 0).toBe(422);

    const again = await browserForm(refused.html);
    expect(again.entries).toMatchObject(bad);
    const fixed = { ...again.entries, qty: '13', total: '19.99' };
    expect((await respond(editPath(id), fixed)).response.kind).toBe('redirect');
    expect(await stored(id)).toEqual({ ...before, qty: 13, reason: 'fraud' });
    const [entry] = await admin.audit.entries({ entityId: id, changes: true, limit: 1 });
    expect(entry?.diff.map((one) => one.field)).toEqual(['qty', 'reason']);
  });

  test('over a row someone else changed, keeps their change where this operator made none', async () => {
    const { id } = await db.tickets.insert({ ...REQUIRED, line: 'old', qty: 1 });
    const drawn = await browserForm((await respond(editPath(id))).html);
    await db.tickets.update(id, { line: 'theirs' });
    const conflict = await respond(editPath(id), { ...drawn.entries, qty: '2' });
    expect(conflict.response.kind === 'document' ? conflict.response.status : 0).toBe(409);

    const again = await browserForm(conflict.html);
    expect(again.entries).toMatchObject({ line: 'theirs', qty: '2' });
    expect((await respond(editPath(id), again.entries)).response.kind).toBe('redirect');
    expect(await stored(id)).toMatchObject({ line: 'theirs', qty: 2 });
  });
});
