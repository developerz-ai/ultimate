// Single responsibility: what an app's own audit log is handed, and what a queued batch does when
// that log cannot write. A draft holds who acted and none of their facts, so a log may store it whole;
// and a chunk whose entry was lost ends as a failed job, with no row after it touched.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { ActorFactMap } from '@ultimat3/core';
import { ctxOf, resetInstrumentation, subscribe, UltimateError, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import { type JobDriver, type JobExecution, jobWorker, memoryJobDriver } from '@ultimat3/jobs';
import { installJobDriver, resetJobDriver } from '@ultimat3/jobs/adapter';
import { invokeRowAction } from './action-row';
import { adminActorFrom } from './actor';
import { type AdminApp, defineAdmin } from './admin';
import { type AuditDraft, type AuditLog, auditEntry, memoryAuditLog } from './audit';
import { withoutFacts } from './audit-seam';
import { type AdminActor, staticAuthz } from './authz';
import { queuedOperator, refuseFactReads } from './batch-facts';
import { ADMIN_BATCH_ENTRY_LOST } from './batch-job';
import { callAdminTool } from './mcp-dispatch';

const draft_docs = entity('admin_draft_docs', {
  columns: { id: uuid().primaryKey(), title: text({ max: 80 }) },
});
const db = database({ draft_docs }, { driver: memoryDriver() });
const PERMS = ['admin:read', 'admin:write', 'admin_draft_docs:write'];

let jobs: JobDriver;
beforeAll(() => {
  jobs = memoryJobDriver();
  installJobDriver(jobs);
});
afterAll(async () => {
  resetJobDriver();
  await jobs.close?.();
  clearRegistry();
});

interface Stored {
  readonly actor: Readonly<Record<string, unknown>>;
  readonly outcome: string;
  readonly entityId: string | null;
}
let stored: Stored[] = [];
let ran: string[] = [];
let warned: Readonly<Record<string, unknown>>[] = [];
beforeEach(() => {
  stored = [];
  ran = [];
  warned = [];
  subscribe('log.record', ({ payload }) => {
    if (payload.message === ADMIN_BATCH_ENTRY_LOST) warned.push(payload.fields);
  });
});
afterEach(() => resetInstrumentation());

/** An app's log that keeps the operator whole, as a jsonb column does. */
const whole = (refuses: (draft: AuditDraft) => boolean = () => false): AuditLog => ({
  kind: 'mine',
  entries: () => Promise.resolve([]),
  atomic: (run) => run(),
  append: async (draft) => {
    const actor = JSON.parse(JSON.stringify(draft.actor)) as Stored['actor'];
    if (refuses(draft)) {
      throw new UltimateError({
        code: 'X_DB_UNAVAILABLE',
        cause: 'the audit table did not answer',
        fix: 'x doctor --json',
      });
    }
    stored.push({ actor, outcome: draft.outcome, entityId: draft.entityId ?? null });
    return auditEntry(draft, crypto.randomUUID(), new Date(0));
  },
});

let mounts = 0;
const appOver = (audit: AuditLog): AdminApp => {
  mounts += 1;
  return defineAdmin({
    basePath: `/draft-${String(mounts)}`,
    entities: [draft_docs],
    db,
    audit,
    auth: { authz: staticAuthz(PERMS) },
    actions: [
      {
        name: 'draft.archive',
        permission: 'admin_draft_docs:write',
        entity: 'admin_draft_docs',
        batch: { threshold: 2, chunk: 10 },
        handle: async ({ input }) => {
          ran.push(String(input['id']));
        },
      },
    ],
  });
};

const archive = async (app: AdminApp, count: number) => {
  const ids: string[] = [];
  for (let at = 0; at < count; at += 1) {
    ids.push(String((await db.draft_docs.insert({ title: `t${String(at)}` })).id));
  }
  const operator = adminActorFrom(
    userActor({
      id: 'op',
      orgId: 'org-a',
      permissions: PERMS,
      facts: { ssn: '123-45' } as ActorFactMap,
    }),
    'en',
    'UTC',
  );
  if (operator === null) expect.unreachable('a signed-in actor became anonymous');
  const ctx = app.ctx({ actor: operator, requestId: 'r' });
  const answer = await callAdminTool(app, ctx, 'admin.action.draft.archive', { ids });
  return { ids, answer };
};
const workerOf = () =>
  jobWorker({
    driver: jobs,
    context: () => ctxOf({ role: 'worker' }),
    drainOnShutdown: false,
  });
const drain = async (): Promise<readonly JobExecution[]> => {
  const worker = workerOf();
  const runs = await worker.tick();
  await worker.stop('test');
  return runs;
};
const rowEntries = () => stored.filter((entry) => entry.entityId !== null);

describe('unit · what an app’s own log is handed', () => {
  test('in the request: who acted, their grants and tenant, and no fact', async () => {
    const { answer } = await archive(appOver(whole()), 2);
    expect(answer).toMatchObject({ ok: true, data: { done: 2 } });
    expect(rowEntries()).toHaveLength(2);
    expect(rowEntries()[0]?.actor).toEqual({
      id: 'op',
      kind: 'user',
      roles: [],
      permissions: PERMS,
      orgId: 'org-a',
      locale: 'en',
      timeZone: 'UTC',
    });
    expect(JSON.stringify(stored)).not.toContain('123-45');
  });

  test('on the worker the same, so every row a chunk ran has its entry', async () => {
    const { ids, answer } = await archive(appOver(whole()), 3);
    expect(answer).toMatchObject({ ok: true, data: { queued: 3 } });
    expect((await drain()).map((run) => run.outcome)).toEqual(['completed']);
    expect(ran).toEqual(ids);
    expect(rowEntries().map((entry) => [entry.entityId, entry.outcome])).toEqual(
      ids.map((id) => [id, 'allowed']),
    );
    expect(JSON.stringify(stored)).not.toContain('ssn');
  });

  test('the log itself is the app’s: its kind and its entries answer through the admin', async () => {
    const log = memoryAuditLog();
    const app = appOver(log);
    await archive(app, 1);
    expect(app.audit.kind).toBe('memory');
    expect(await app.audit.entries()).toEqual(await log.entries());
    expect((await log.entries()).length).toBeGreaterThan(0);
  });
});

describe('unit · a chunk whose audit entry cannot be written', () => {
  test('is a failed job with the log’s own error, and no row after it is touched', async () => {
    let asked = 0;
    const app = appOver(
      whole((draft) => {
        if (draft.entityId === null || draft.entityId === undefined) return false;
        if (draft.outcome === 'allowed') asked += 1;
        return asked >= 2;
      }),
    );
    const { ids } = await archive(app, 4);
    const [run] = await drain();
    expect(run?.outcome).not.toBe('completed');
    expect(run?.code).toBe('X_DB_UNAVAILABLE');
    // The second row's handler ran before its entry was asked for; the third never started.
    expect(ran).toEqual(ids.slice(0, 2));
    expect(warned).toMatchObject([
      { action: 'draft.archive', row: ids[1], code: 'X_DB_UNAVAILABLE' },
    ]);
  });

  test('and once it is retried, a row that has its entry is not run again', async () => {
    let lost: string | undefined;
    const app = appOver(whole((draft) => lost !== undefined && draft.entityId === lost));
    const { ids } = await archive(app, 4);
    [, lost] = ids;
    // One worker for both attempts: to stop it is to close this queue.
    const worker = workerOf();
    const [failed] = await worker.tick();
    expect(failed?.outcome).not.toBe('completed');
    expect(ran).toEqual(ids.slice(0, 2));

    lost = undefined;
    await jobs.introspect?.requeue(String(failed?.jobId));
    expect((await worker.tick()).map((run) => run.outcome)).toEqual(['completed']);
    await worker.stop('test');
    // The second ran with no entry, so it is owed one; the first is on the log and stays as it was.
    expect(ran).toEqual([0, 1, 1, 2, 3].map((at) => ids[at] ?? 'none'));
    expect(rowEntries().map((entry) => entry.entityId)).toEqual(ids);
  });

  test('so is one whose log took the `failed` entry and not the `allowed` one', async () => {
    const app = appOver(
      whole((draft) => draft.outcome === 'allowed' && typeof draft.entityId === 'string'),
    );
    const { ids } = await archive(app, 3);
    const [run] = await drain();
    expect(run?.code).toBe('X_DB_UNAVAILABLE');
    expect(ran).toEqual(ids.slice(0, 1));
    expect(rowEntries()).toMatchObject([{ entityId: ids[0], outcome: 'failed' }]);
  });
});

// A spread copies what an object holds itself; a class answers from its prototype.
class Operator implements AdminActor {
  readonly #row = { id: 'op-1', org: 'org-1' };
  get id() {
    return this.#row.id;
  }
  get orgId() {
    return this.#row.org;
  }
  get roles() {
    return ['admin'];
  }
  get facts(): ActorFactMap {
    return expect.unreachable('a fact was read for the log');
  }
}

test('unit · admin · an operator that is a class with getters is still named in the log', async () => {
  const log = withoutFacts(whole());
  await log.append({ ...draftBy(new Operator()) });
  expect(stored[0]?.actor).toEqual({ id: 'op-1', orgId: 'org-1', roles: ['admin'] });
});

// A log of JSON writes whatever the object holds itself, and an app names its own fields as it likes.
test('unit · admin · the log gets the declared fields of an operator and nothing it holds beside them', async () => {
  class Loaded implements AdminActor {
    readonly id = 'op-2';
    readonly roles = ['admin'];
    readonly loaded = { plan: 'pro-secret' };
    readonly onBehalfOf = { actorId: 'eng-7', actorKind: 'user', loaded: this.loaded } as const;
    get facts(): ActorFactMap {
      return this.loaded as unknown as ActorFactMap;
    }
  }
  await withoutFacts(whole()).append(draftBy(new Loaded()));
  expect(stored[0]?.actor).toEqual({
    id: 'op-2',
    roles: ['admin'],
    onBehalfOf: { actorId: 'eng-7', actorKind: 'user' },
  });
});

test('unit · admin · an operator’s own toJSON puts none of the facts back into a log of JSON', async () => {
  const facts = { plan: 'pro' };
  const operator = { id: 'op-3', facts, toJSON: () => ({ id: 'op-3', facts }) };
  await withoutFacts(whole()).append(draftBy(operator as unknown as AdminActor));
  expect(stored[0]?.actor).toEqual({ id: 'op-3' });
});

test('unit · admin · a row scope is asked about that operator whole before a batch is queued', () => {
  class OnPlan extends Operator {
    override get facts(): ActorFactMap {
      return { plan: 'pro' } as unknown as ActorFactMap;
    }
  }
  const seen: AdminActor[] = [];
  const app = defineAdmin({
    basePath: '/draft-rows',
    entities: [draft_docs],
    db,
    resources: {
      admin_draft_docs: {
        rows: (actor) => {
          seen.push(actor);
          return [{ field: 'title', op: 'eq', value: actor.id }];
        },
      },
    },
    auth: { authz: staticAuthz(PERMS) },
  });
  const resource = app.resource('admin_draft_docs');
  const action = {
    name: 'draft.touch',
    permission: 'admin_draft_docs:write',
    handle: async () => {},
  };
  const ctx = { ...app.ctx({ actor: { id: 'x' }, requestId: 'r' }), actor: new OnPlan() };
  refuseFactReads({ action, resource, ctx }, queuedOperator(ctx.actor));
  expect(seen.map(({ id, orgId }) => [id, orgId])).toEqual([['op-1', 'org-1']]);
});

function draftBy(actor: AdminActor): AuditDraft {
  return {
    actor,
    action: 'admin.update',
    entity: 'admin_draft_docs',
    entityId: 'd-1',
    outcome: 'allowed',
    diff: [],
  } as unknown as AuditDraft;
}

// What a queue carries is JSON: a class arrives as its declared fields, on the worker and in the look before.
test('unit · admin · a row scope that calls a method of the operator runs no row of a queued batch', async () => {
  class Lead implements AdminActor {
    readonly id = 'op-4';
    readonly permissions = PERMS;
    constructor(readonly facts?: ActorFactMap) {}
    title() {
      return 't0';
    }
  }
  const app = defineAdmin({
    basePath: '/draft-method',
    entities: [draft_docs],
    db,
    audit: whole(),
    resources: {
      admin_draft_docs: {
        rows: (actor) => [{ field: 'title', op: 'eq', value: (actor as Lead).title() }],
      },
    },
    auth: { authz: staticAuthz(PERMS) },
    actions: [
      {
        name: 'draft.sign',
        permission: 'admin_draft_docs:write',
        entity: 'admin_draft_docs',
        batch: { threshold: 1, chunk: 10 },
        handle: async ({ input }) => {
          ran.push(String(input['id']));
        },
      },
    ],
  });
  const ids: string[] = [];
  for (const title of ['t0', 't0']) ids.push(String((await db.draft_docs.insert({ title })).id));
  const sign = (operator: AdminActor) =>
    callAdminTool(app, app.ctx({ actor: operator, requestId: 'r' }), 'admin.action.draft.sign', {
      ids,
    });

  const facts = { plan: 'pro' } as unknown as ActorFactMap;
  await expect(sign(new Lead(facts))).rejects.toThrow(TypeError);
  expect(await drain()).toEqual([]);

  expect(await sign(new Lead())).toMatchObject({ ok: true, data: { queued: 2 } });
  expect((await drain()).map((run) => run.outcome)).toEqual(['completed']);
  expect(ran).toEqual([]);
  // The scope threw before the gate was asked, and the log names each row all the same.
  const failed = ids.map((entityId) => ({ entityId, outcome: 'failed' }));
  expect(rowEntries()).toMatchObject(failed);

  // One row, in the request: the entry, and the scope's own error.
  const resource = app.resource('admin_draft_docs');
  const [action] = resource.actions;
  const [id] = ids;
  if (action === undefined || id === undefined) return expect.unreachable('an action and a row');
  const ctx = app.ctx({ actor: { id: 'op-5', permissions: PERMS }, requestId: 'r' });
  await expect(invokeRowAction({ resource, action, id, ctx })).rejects.toThrow('title');
  expect(rowEntries()).toMatchObject([...failed, { entityId: id, outcome: 'failed' }]);
});
