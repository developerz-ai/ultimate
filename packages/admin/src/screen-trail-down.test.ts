// An admin whose audit log refuses entries, with an error that reads like a refusal of the app's (a 4xx).
// It is the log's and never the write's: no form is drawn for it, and no row for who may not change
// it. What the write itself was refused with is answered as if the entry had been written.

import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  ctxOf,
  defineError,
  isJsonObject,
  logger,
  runWithContext,
  userActor,
} from '@ultimat3/core';
import {
  clearRegistry,
  database,
  entity,
  integer,
  memoryDriver,
  text,
  uuid,
} from '@ultimat3/entity';
import { t } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import { type AuditLog, memoryAuditLog } from './audit';
import { type AdminAuthz, adminDenied, staticAuthz } from './authz';
import { ADMIN_BATCH_ROW_FAULT, runAdminBatch } from './batch';
import type { AdminAction } from './registry';
import { adminRepoFor } from './repo-entity';
import type { AdminRouteResponse } from './screen-frame';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const ENTITY = 'trail_notes';
const notes = entity(ENTITY, {
  columns: {
    id: uuid().primaryKey(),
    title: text({ max: 80 }),
    lockVersion: integer().default(0),
  },
  version: 'lockVersion',
});
const db = database({ notes }, { driver: memoryDriver() });
const stored = adminRepoFor(notes, db.notes);

const fault = (code: string, status: number) =>
  defineError({ code, title: 'refused', status, cause: `it was ${code}`, fix: 'x doctor' });
const FullError = fault('X_TRAIL_TEST_FULL', 409);
const RuleError = fault('X_TRAIL_TEST_RULE', 403);
const full = new FullError();

/** A log that takes no entry. */
const down: AuditLog = { ...memoryAuditLog(), append: () => Promise.reject(full) };

/** Of a batch: whose entry is written after the handler, before it, and in its place. */
const BATCHES: readonly AdminAction[] = [
  { name: 'note.after' },
  { name: 'note.before', savesAsItGoes: true },
  { name: 'note.instead', when: () => false },
].map((one) => ({
  ...one,
  permission: `${ENTITY}:write`,
  entity: ENTITY,
  batch: true,
  handle: async () => undefined,
}));

/** Another person saves first, or deletes the row, between the admin's read and its write. */
let overtaken: boolean | 'deleted' = false;
const admins = (authz: AdminAuthz, audit: AuditLog): AdminApp =>
  defineAdmin({
    basePath: '/trail',
    entities: [notes],
    db,
    audit,
    auth: { authz },
    resources: {
      [ENTITY]: {
        repo: {
          ...stored,
          update: async (id, patch) => {
            if (overtaken) await db.notes.update(id, { title: 'Theirs', lockVersion: 0 });
            if (overtaken !== 'deleted') return stored.update(id, patch);
            // As a driver whose update found the version gone answers, whatever became of the row.
            const lost = stored.update(id, { ...patch, lockVersion: -1 }).catch((error) => error);
            const error = await lost;
            await db.notes.delete(id);
            throw error;
          },
        },
      },
    },
    actions: [
      {
        name: 'note.pin',
        permission: `${ENTITY}:write`,
        entity: ENTITY,
        input: t.object({ why: t.string }),
        handle: async () => undefined,
      },
      ...BATCHES,
    ],
  });

let id = '';
beforeEach(async () => {
  overtaken = false;
  id = String((await db.notes.insert({ title: 'Payroll' })).id);
});
afterAll(clearRegistry);

const ask = (
  admin: AdminApp,
  path: string,
  form: Readonly<Record<string, unknown>> | null,
): Promise<{ readonly answer: AdminRouteResponse; readonly html: string }> =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-op', roles: [] }), tz: 'UTC', locale: 'en' }),
    async () => {
      const url = new URL(path, 'http://localhost');
      const matched = adminRouteMatch(admin, url.pathname);
      if (matched === null) return expect.unreachable(`no admin route matches ${path}`);
      const answer = await matched.route.respond({
        ctx: await admin.requestCtx(new Request(url)),
        params: matched.params,
        url: url.href,
        method: form === null ? 'GET' : 'POST',
        form,
      });
      if (answer.kind === 'redirect') return { answer, html: '' };
      return {
        answer,
        html: await renderComponent(() => answer.body, {}, 'apps/admin/app/admin/page.tsx'),
      };
    },
  );

const titleOf = (row: unknown): unknown => (isJsonObject(row) ? row['title'] : undefined);

const READS = ['admin:read', `${ENTITY}:read`];
const WRITES = [...READS, 'admin:write', `${ENTITY}:write`];
const edit = (): string => `/trail/${ENTITY}/${id}/edit`;
const pin = { _operation: 'action', name: 'note.pin', 'input.why': 'typed' };

describe('unit · the trail takes no entry', () => {
  test('a denied edit draws no form: the log failed, and the row is not theirs to change', async () => {
    const admin = admins(staticAuthz(READS), down);
    await expect(ask(admin, edit(), { title: 'Mine', _version: 'x' })).rejects.toBe(full);
  });

  test('neither does a denied action, nor an allowed one whose entry could not be kept', async () => {
    for (const grants of [READS, WRITES]) {
      const admin = admins(staticAuthz(grants), down);
      await expect(ask(admin, `/trail/${ENTITY}/${id}`, pin)).rejects.toBe(full);
    }
  });

  test.each(BATCHES)('nor does a batch tell it as what $name refused its row with', async (one) => {
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const admin = admins(staticAuthz(WRITES), down);
      const ctx = admin.ctx({ actor: { id: 'u-op', roles: [] }, requestId: 'r-batch' });
      const selection = { kind: 'ids', ids: [id] } as const;
      const resource = admin.resource(ENTITY);
      const answer = await runAdminBatch({ resource, action: one, ctx, selection });
      const row = { id, outcome: 'failed', reason: 'admin.error.action-failed' };
      expect(answer).toMatchObject({ ok: true, failed: 1 });
      expect(answer).toHaveProperty('rows', [row]);
      // For the operator it is a fault, in the log's own words.
      const faults = error.mock.calls.filter(([message]) => message === ADMIN_BATCH_ROW_FAULT);
      expect(faults.map(([, fields]) => fields)).toMatchObject([{ row: id, code: full.code }]);
    } finally {
      error.mockRestore();
    }
  });

  test('a rule that refuses by throwing draws no row either', async () => {
    const rule = new RuleError();
    const reads = staticAuthz(READS);
    const authz: AdminAuthz = {
      decide: (asked) => {
        if (asked.permission === `${ENTITY}:write`) throw rule;
        return asked.permission === 'admin:write'
          ? staticAuthz(WRITES).decide(asked)
          : reads.decide(asked);
      },
    };
    const admin = admins(authz, memoryAuditLog());
    await expect(ask(admin, edit(), { title: 'Mine', _version: 'x' })).rejects.toBe(rule);
  });

  test('a write that lost the race is the same page: their row, and what was typed', async () => {
    const pages: string[] = [];
    for (const audit of [memoryAuditLog(), down]) {
      overtaken = false;
      id = String((await db.notes.insert({ title: 'Payroll' })).id);
      const admin = admins(staticAuthz(WRITES), audit);
      const shown = await ask(admin, edit(), null);
      const version = /name="_version" value="([^"]*)"/.exec(shown.html)?.[1] ?? '';
      overtaken = true;
      const { answer, html } = await ask(admin, edit(), { title: 'Mine', _version: version });
      expect(answer).toMatchObject({ kind: 'document', status: 409 });
      // What the lock threw, where no entry says it: the page is for a person, and a program reads that.
      const refusal = answer.kind === 'document' ? answer.refusal : undefined;
      if (audit === down) expect(refusal).toBeUltimateError('X_ENTITY_STALE');
      else expect(refusal).toBeUndefined();
      expect(html).toContain('value="Mine"');
      // Under the version their save left, so that saving again is a decision and not an accident.
      expect(/name="_version" value="([^"]*)"/.exec(html)?.[1]).not.toBe(version);
      const same = html.replaceAll(id, 'ID').replace(/name="_version" value="[^"]*"/, 'VERSION');
      // The ids of the controls are counted on across pages.
      pages.push(same.replaceAll(/field-\w+/g, 'FIELD'));
    }
    expect(pages[1]).toBe(pages[0]);
  });

  // The rule is asked of the row that is drawn, and not of the one that was there before the race.
  test('their save took the row out of reach: refused, and nothing of it is drawn', async () => {
    const grants = staticAuthz(WRITES);
    const authz: AdminAuthz = {
      decide: (asked) =>
        asked.permission === `${ENTITY}:write` && titleOf(asked.subject?.row) === 'Theirs'
          ? adminDenied(asked.permission, 'admin.policy.not-granted')
          : grants.decide(asked),
    };
    for (const audit of [memoryAuditLog(), down]) {
      overtaken = false;
      id = String((await db.notes.insert({ title: 'Payroll' })).id);
      const admin = admins(authz, audit);
      const shown = await ask(admin, edit(), null);
      const version = /name="_version" value="([^"]*)"/.exec(shown.html)?.[1] ?? '';
      overtaken = true;
      const { answer, html } = await ask(admin, edit(), { title: 'Mine', _version: version });
      expect(answer).toMatchObject({ kind: 'document', status: 403 });
      expect(answer).not.toHaveProperty('refusal');
      expect(html).not.toContain('Theirs');
      expect(html).not.toContain('name="_version"');
    }
  });

  test('a row deleted in the race is missing, and no form offers to save it again', async () => {
    for (const audit of [memoryAuditLog(), down]) {
      overtaken = false;
      id = String((await db.notes.insert({ title: 'Payroll' })).id);
      const admin = admins(staticAuthz(WRITES), audit);
      const shown = await ask(admin, edit(), null);
      const version = /name="_version" value="([^"]*)"/.exec(shown.html)?.[1] ?? '';
      overtaken = 'deleted';
      const { answer, html } = await ask(admin, edit(), { title: 'Mine', _version: version });
      expect(answer).toMatchObject({ kind: 'document', status: 404 });
      expect(answer).not.toHaveProperty('refusal');
      expect(html).not.toContain('name="_version"');
    }
  });
});
