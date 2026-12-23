// Clearing a stored secret from the edit form. A sealed value is never drawn, so an empty box can
// only mean "leave it": clearing one is a choice of its own, offered where the column takes NULL,
// and no save that did not make that choice ever clears anything.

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
import type { AdminApp } from './admin';
import { memoryAuditLog } from './audit';
import { staticAuthz } from './authz';
import { browserForm } from './browser-form-fixture';
import { adminUpdate, type CrudCtx } from './crud';
import { readForm } from './form-decode';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const accounts = entity('sc_accounts', {
  columns: {
    id: uuid().primaryKey(),
    title: text({ max: 20 }),
    apiKey: text({ max: 80 }).sealed().nullable(),
    password: text({ max: 80 }).sealed(),
    recovery: text({ max: 80 }).sealed().nullable(),
  },
});
const db = database({ accounts }, { driver: memoryDriver() });
let admin: AdminApp;

const CLEAR = 'apiKey.clear';

beforeAll(() => {
  admin = defineAdmin({
    entities: [accounts],
    db,
    resources: { sc_accounts: { fields: { recovery: { on: 'create' } } } },
  });
  defineRoles({
    ...previousRoles,
    keeper: { grants: ['admin:read', 'admin:write', 'sc_accounts:read', 'sc_accounts:write'] },
  });
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

const ask = (path: string, form?: Readonly<Record<string, unknown>>) =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-k', roles: ['keeper'] }), tz: 'UTC', locale: 'en' }),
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
      return { status: response.kind === 'document' ? response.status : 303, html };
    },
  );

const made = async (): Promise<string> =>
  (
    await db.accounts.insert({
      title: 'A',
      apiKey: 'CANARY-KEY',
      password: 'CANARY-PASS',
      recovery: 'CANARY-RECOVERY',
    })
  ).id;

const secretsOf = async (id: string) => {
  const row = await db.accounts.where({ id }).one();
  return { apiKey: row?.apiKey, password: row?.password, recovery: row?.recovery };
};
const KEPT = { apiKey: 'CANARY-KEY', password: 'CANARY-PASS', recovery: 'CANARY-RECOVERY' };

const editPath = (id: string): string => `/admin/sc_accounts/${id}/edit`;
const drawn = async (id: string) => (await ask(editPath(id))).html;
const boxes = (html: string): readonly string[] =>
  [...html.matchAll(/<input[^>]*type="checkbox"[^>]*>/g)].map((match) => match[0]);

describe('unit · the clear control', () => {
  test('is an unticked box, on an edit, beside a sealed column that takes NULL — and no other', async () => {
    const found = boxes(await drawn(await made()));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`name="${CLEAR}"`);
    expect(found[0]).not.toMatch(/\schecked/);
    expect(boxes((await ask('/admin/sc_accounts/new')).html)).toEqual([]);
  });

  test('says what it does through the catalog', async () => {
    const html = await drawn(await made());
    expect(html).toContain('Clear the stored value');
    expect(html).not.toContain('⟦admin.form.secret-clear⟧');
  });
});

describe('unit · clearing', () => {
  test('a save that does not tick it leaves every secret as it is', async () => {
    const id = await made();
    const { entries } = await browserForm(await drawn(id));
    expect(Object.hasOwn(entries, CLEAR)).toBe(false);
    expect((await ask(editPath(id), { ...entries, title: 'B' })).status).toBe(303);
    expect(await secretsOf(id)).toEqual(KEPT);
  });

  test('ticked, that column is null and the log says it changed, never from what', async () => {
    const id = await made();
    const { entries } = await browserForm(await drawn(id));
    expect((await ask(editPath(id), { ...entries, [CLEAR]: 'on' })).status).toBe(303);
    expect(await secretsOf(id)).toEqual({ ...KEPT, apiKey: null });
    const [entry] = await admin.audit.entries({ entityId: id, changes: true, limit: 1 });
    expect(entry?.diff).toEqual([{ field: 'apiKey', before: '[redacted]', after: '[redacted]' }]);
  });

  test('ticked beside a new value, the new value is what is stored', async () => {
    const id = await made();
    const { entries } = await browserForm(await drawn(id));
    await ask(editPath(id), { ...entries, [CLEAR]: 'on', apiKey: 'NEXT-KEY' });
    expect(await secretsOf(id)).toEqual({ ...KEPT, apiKey: 'NEXT-KEY' });
  });

  test('posted for a column the form offers none for, it clears nothing', async () => {
    const id = await made();
    const { entries } = await browserForm(await drawn(id));
    const forged = { ...entries, 'password.clear': 'on', 'recovery.clear': 'on' };
    expect((await ask(editPath(id), forged)).status).toBe(303);
    expect(await secretsOf(id)).toEqual(KEPT);
  });

  test('a refused save, and one over a changed row, keep the choice and clear nothing yet', async () => {
    const id = await made();
    const { entries } = await browserForm(await drawn(id));
    const ticked = { ...entries, [CLEAR]: 'on' };
    const refused = await ask(editPath(id), { ...ticked, title: 'x'.repeat(40) });
    expect(refused.status).toBe(422);
    expect((await browserForm(refused.html)).entries[CLEAR]).toBe('on');

    await db.accounts.update(id, { title: 'theirs' });
    const stale = await ask(editPath(id), ticked);
    expect(stale.status).toBe(409);
    const again = await browserForm(stale.html);
    expect(again.entries[CLEAR]).toBe('on');
    expect(await secretsOf(id)).toEqual(KEPT);
    expect((await ask(editPath(id), again.entries)).status).toBe(303);
    expect(await secretsOf(id)).toEqual({ ...KEPT, apiKey: null });
  });
});

describe('unit · adminUpdate', () => {
  const ctx = (): CrudCtx => ({
    actor: { id: 'u_1' },
    authz: staticAuthz(['admin:write', 'sc_accounts:write']),
    audit: memoryAuditLog(),
    requestId: 'req_clear',
  });
  const resource = () => admin.resource('sc_accounts');

  test('`null` in a patch is still "unchanged": only `clear` clears', async () => {
    const id = await made();
    const kept = await adminUpdate(resource(), ctx(), id, { apiKey: null });
    expect(kept.ok).toBe(true);
    expect(await secretsOf(id)).toEqual(KEPT);
    const cleared = await adminUpdate(resource(), ctx(), id, {}, { clear: ['apiKey'] });
    expect(cleared.ok).toBe(true);
    expect(await secretsOf(id)).toEqual({ ...KEPT, apiKey: null });
  });

  test('a column this side of the form does not have is not cleared, by either door', async () => {
    // `recovery` is `on: 'create'`: set once, and no more cleared than it is replaced.
    const id = await made();
    await adminUpdate(resource(), ctx(), id, {}, { clear: ['recovery', 'title', 'nope'] });
    expect(await secretsOf(id)).toEqual(KEPT);
    const read = readForm(resource(), { 'recovery.clear': 'on', [CLEAR]: 'on' }, { title: 'A' });
    expect(read.clear).toEqual(['apiKey']);
    // A create has no stored value to clear.
    expect(readForm(resource(), { [CLEAR]: 'on' }).clear).toEqual([]);
  });

  test('a column that takes no NULL is refused against its name, and nothing is written', async () => {
    const id = await made();
    const refused = await adminUpdate(
      resource(),
      ctx(),
      id,
      { title: 'B' },
      { clear: ['password'] },
    );
    if (refused.ok || refused.kind !== 'invalid') return expect.unreachable('expected a refusal');
    expect(refused.issues.map((issue) => [issue.path, issue.messageKey])).toEqual([
      ['password', 'admin.error.secret-required'],
    ]);
    expect((await db.accounts.where({ id }).one())?.title).toBe('A');
    expect(await secretsOf(id)).toEqual(KEPT);
  });
});
