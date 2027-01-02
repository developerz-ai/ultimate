// What a batch says of a row whose handler threw. A refusal is told in its own words, to the person
// on the page of counts and to an agent alike: which row, why, and what to do. A fault is told as
// one and reported, since nobody else will. And what a queue keeps of a row holds no words.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, defineError, logger, runWithContext, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import type { AdminApp } from './admin';
import { memoryAuditLog } from './audit';
import { staticAuthz } from './authz';
import { ADMIN_BATCH_ROW_FAULT, type BatchRow } from './batch';
import { runBatchChunk } from './batch-job';
import type { AdminRouteResponse } from './screen-frame';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');
const { callAdminTool } = await import('./mcp-dispatch');

const ENTITY = 'batch_refusal_orgs';
const orgs = entity(ENTITY, { columns: { id: uuid().primaryKey(), name: text({ max: 80 }) } });
const db = database({ orgs }, { driver: memoryDriver() });

const SecondPersonError = defineError<{ readonly approval: string }>({
  code: 'X_BATCH_REFUSAL_TEST_SECOND_PERSON',
  title: 'a change that needs a second person',
  status: 409,
  cause: (fault) => `a second person runs it with approval code ${fault.approval}`,
  fix: 'bun test ./packages/admin/src/batch-refusal.test.ts',
  callerFix: 'Hand the code to a second person.',
});
const DownError = defineError({
  code: 'X_BATCH_REFUSAL_TEST_DOWN',
  title: 'the service is down',
  status: 503,
  cause: 'the ledger at db.internal does not answer',
  fix: 'bun test ./packages/admin/src/batch-refusal.test.ts',
});

const PERMS = ['admin:read', 'admin:write', `${ENTITY}:read`, `${ENTITY}:write`];
const actor = { id: 'u-op', roles: ['ops'], permissions: PERMS };
/** What each row's handler throws, by the row's id. */
const throws = new Map<string, unknown>();
let admin: AdminApp;
let fine = '';
let refused = '';
let broken = '';

beforeAll(async () => {
  admin = defineAdmin({
    basePath: '/batch-refusal',
    entities: [orgs],
    db,
    audit: memoryAuditLog(),
    auth: { authz: staticAuthz(PERMS) },
    actions: [
      {
        name: 'org.suspend',
        permission: `${ENTITY}:write`,
        entity: ENTITY,
        batch: true,
        handle: async ({ input }) => {
          const thrown = throws.get(String(input['id']));
          if (thrown !== undefined) throw thrown;
        },
      },
    ],
  });
  const insert = async (name: string) => String((await db.orgs.insert({ name })).id);
  fine = await insert('fine');
  refused = await insert('refused');
  broken = await insert('broken');
  throws.set(refused, new SecondPersonError({ approval: '4711' }));
  throws.set(broken, new DownError());
});
afterAll(() => clearRegistry());

const WORDS = {
  code: 'X_BATCH_REFUSAL_TEST_SECOND_PERSON',
  title: 'a change that needs a second person',
  cause: 'a second person runs it with approval code 4711',
  fix: 'Hand the code to a second person.',
};

/** `work`, and the faults of rows it logged meanwhile. */
async function faultsOf<T>(work: () => Promise<T>) {
  const error = spyOn(logger, 'error').mockImplementation(() => undefined);
  try {
    const answer = await work();
    const lines = error.mock.calls.filter(([message]) => message === ADMIN_BATCH_ROW_FAULT);
    return { answer, faults: lines.map(([, fields]) => fields) };
  } finally {
    error.mockRestore();
  }
}

const post = (ids: readonly string[]) =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-op', roles: ['ops'] }), tz: 'UTC', locale: 'en' }),
    async () => {
      const url = `http://localhost/batch-refusal/${ENTITY}`;
      const matched = adminRouteMatch(admin, new URL(url).pathname);
      if (matched === null) return expect.unreachable(`no route at ${url}`);
      const answer: AdminRouteResponse = await matched.route.respond({
        ctx: admin.ctx({ actor, requestId: 'r-page' }),
        params: matched.params,
        url,
        method: 'POST',
        form: { _operation: 'batch', name: 'org.suspend', selection: 'checked', ids },
      });
      if (answer.kind !== 'document') return expect.unreachable('the batch redirected');
      return renderComponent(() => answer.body, {}, 'apps/admin/app/admin/page.tsx');
    },
  );

describe('unit · a batch whose rows refuse', () => {
  test('the page tells each refusal in its own words, and a fault as one', async () => {
    const { answer: html } = await faultsOf(() => post([fine, refused, broken]));
    for (const words of Object.values(WORDS)) expect(html).toContain(words);
    expect(html).toContain('The action threw before it finished.');
    expect(html).not.toContain('db.internal');
  });

  test('an agent is told the same, and the counts are what they were', async () => {
    const { answer } = await faultsOf(() =>
      callAdminTool(admin, admin.ctx({ actor, requestId: 'r-mcp' }), 'admin.action.org.suspend', {
        ids: [fine, refused, broken],
      }),
    );
    expect(answer).toMatchObject({
      ok: true,
      data: {
        done: 1,
        failed: 2,
        rows: [
          { id: refused, outcome: 'failed', reason: 'admin.error.action-failed', error: WORDS },
          { id: broken, outcome: 'failed', reason: 'admin.error.action-failed' },
        ],
      },
    });
    expect(JSON.stringify(answer)).not.toContain('db.internal');
  });

  test('a fault is logged with its row, and a refusal is not', async () => {
    const { faults } = await faultsOf(() => post([refused, broken]));
    expect(faults).toMatchObject([
      { action: 'org.suspend', row: broken, code: 'X_BATCH_REFUSAL_TEST_DOWN' },
    ]);
  });

  test('what a queue keeps of a refused row is its code, and none of what it said', async () => {
    const kept: BatchRow[] = [];
    await faultsOf(() =>
      runBatchChunk(
        {
          basePath: '/batch-refusal',
          entity: ENTITY,
          action: 'org.suspend',
          ids: [refused],
          input: '{}',
          batchId: 'b-1',
          index: 0,
          requestId: 'r-queue',
          actor: { id: 'u-op', kind: 'user', roles: ['ops'], permissions: PERMS },
        },
        async (_name, run) => {
          const rows = await run();
          kept.push(...rows);
          return rows;
        },
      ),
    );
    expect(kept).toEqual([
      {
        id: refused,
        outcome: 'failed',
        reason: 'admin.error.action-failed',
        error: { code: WORDS.code, title: WORDS.title },
      },
    ]);
  });
});
