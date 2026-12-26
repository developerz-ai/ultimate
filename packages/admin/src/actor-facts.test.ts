// The app's own facts cross into the admin with the actor, so a rule that reads one decides here as
// on the app's routes. A queued chunk carries their names alone: a rule that reads one there is refused.

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type { Actor, ActorFactMap, ServiceRegistration } from '@ultimat3/core';
import {
  actorFact,
  agentActor,
  ctxOf,
  defineService,
  isUltimateError,
  registeredServices,
  resetInstrumentation,
  restoreServices,
  runWithContext,
  subscribe,
  UltimateError,
  useContext,
  userActor,
  useService,
} from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import { type JobDriver, type JobExecution, jobWorker, memoryJobDriver } from '@ultimat3/jobs';
import { installJobDriver, resetJobDriver } from '@ultimat3/jobs/adapter';
import { can, definePermissions, scoped } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { adminActorFrom, adminActorOf, coreActorOf } from './actor';
import { type AdminApp, defineAdmin } from './admin';
import { ADMIN_BATCH_FACT_WITHHELD } from './batch-facts';
import { type AdminBatchChunk, runBatchChunk } from './batch-job';
import { callAdminTool } from './mcp-dispatch';
import { policyAuthz } from './policy-bridge';
import type { AdminAction } from './registry';
import type { AdminRowScope } from './resource-list';

const fact_docs = entity('admin_fact_docs', {
  columns: { id: uuid().primaryKey(), title: text({ max: 80 }) },
});
const db = database({ fact_docs }, { driver: memoryDriver() });
const PERMS = [
  'admin:read',
  'admin:write',
  'admin_fact_docs:read',
  'admin_fact_docs:write',
] as const;

/** `ActorFacts` is the app's to declare; this suite declares none, so the map is widened here. */
const facts = (map: Readonly<Record<string, unknown>>) => map as ActorFactMap;
const factOf = (actor: Actor | null | undefined, name: string): unknown =>
  (actor?.facts as Readonly<Record<string, unknown>> | undefined)?.[name];

const authz = () =>
  policyAuthz({
    policies: {
      'admin_fact_docs:write': can(
        'admin_fact_docs:write' as never,
        ({ actor }) => factOf(actor, 'suspended') !== true,
      ),
    },
  });

const ran: string[] = [];
const archive: AdminAction = {
  name: 'fact.archive',
  permission: 'admin_fact_docs:write',
  entity: 'admin_fact_docs',
  batch: { threshold: 1, chunk: 1 },
  handle: async ({ input }) => {
    ran.push(String(input['id']));
  },
};

let jobs: JobDriver;
beforeAll(() => {
  definePermissions([...PERMS]);
  jobs = memoryJobDriver();
  installJobDriver(jobs);
});
afterAll(async () => {
  resetJobDriver();
  await jobs.close?.();
  clearRegistry();
});

const operator = (map: Readonly<Record<string, unknown>>) => {
  const actor = adminActorFrom(
    userActor({ id: 'op', permissions: [...PERMS], facts: facts(map) }),
    'en',
    'UTC',
  );
  return actor ?? expect.unreachable('a signed-in actor became anonymous');
};

describe('unit · the facts cross both mappings', () => {
  test('a user and an agent come back with the facts they went in with', () => {
    const friends = new Set(['a']);
    for (const actor of [
      userActor({ id: 'u', facts: facts({ plan: 'pro', friends }) }),
      agentActor({ id: 'g', facts: facts({ plan: 'pro', friends }) }),
    ]) {
      expect(coreActorOf(adminActorOf(actor)).facts).toEqual(facts({ plan: 'pro', friends }));
    }
  });

  test('so does one whose only fact is under a symbol', () => {
    const SUSPENDED = Symbol('suspended');
    const actor = userActor({ id: 'u', facts: facts({ [SUSPENDED]: true } as never) });
    const back = coreActorOf(adminActorOf(actor)).facts as Readonly<Record<symbol, unknown>>;
    expect(back[SUSPENDED]).toBe(true);
  });

  test('no facts stay absent, rather than an empty map', () => {
    expect(Object.keys(adminActorOf(userActor({ id: 'u' })))).not.toContain('facts');
  });

  test('a fact that is there and undefined is there in the admin too: a rule may ask for that', () => {
    const unresolved = userActor({ id: 'u', facts: facts({ plan: undefined }) });
    expect(Object.keys(coreActorOf(adminActorOf(unresolved)).facts ?? {})).toEqual(['plan']);
  });

  test('a rule that reads a fact decides in the admin as it does on the app’s routes', () => {
    const decide = (map: Readonly<Record<string, unknown>>) =>
      authz().decide({ permission: 'admin_fact_docs:write', actor: operator(map) }).allowed;
    expect(decide({ suspended: true })).toBe(false);
    expect(decide({ suspended: false })).toBe(true);
    expect(decide({})).toBe(true);
  });
});

describe('unit · a queued batch and the operator’s facts', () => {
  /** What the rule, the row scope and the handler do here; each test says its own. */
  type Rule = (args: { readonly actor: Actor | null; readonly row: unknown }) => boolean;
  let mounts = 0;
  const app = (
    rule: Rule,
    more: { readonly handle?: AdminAction['handle']; readonly rows?: AdminRowScope } = {},
  ) => {
    mounts += 1;
    return defineAdmin({
      basePath: `/fact-batch-${String(mounts)}`,
      entities: [fact_docs],
      ...(more.rows === undefined ? {} : { resources: { admin_fact_docs: { rows: more.rows } } }),
      db,
      actions: [{ ...archive, ...(more.handle === undefined ? {} : { handle: more.handle }) }],
      auth: {
        authz: policyAuthz({
          policies: {
            'admin:read': can('admin:read' as never),
            'admin:write': can('admin:write' as never),
            'admin_fact_docs:read': can('admin_fact_docs:read' as never),
            'admin_fact_docs:write': can('admin_fact_docs:write' as never, ({ actor, row }) =>
              rule({ actor, row }),
            ),
          },
        }),
      },
    });
  };
  const insert = (titles: readonly string[]): Promise<string[]> =>
    Promise.all(titles.map(async (title) => String((await db.fact_docs.insert({ title })).id)));
  const batch = (admin: AdminApp, map: Readonly<Record<string, unknown>>, ids: readonly string[]) =>
    callAdminTool(
      admin,
      admin.ctx({ actor: operator(map), requestId: 'r' }),
      'admin.action.fact.archive',
      { ids: [...ids] },
    );
  const queuedRows = async (): Promise<number> =>
    (await jobs.stats()).reduce((sum, queue) => sum + queue.ready, 0);
  /** Every queued chunk, run as `jobWorker` runs it. */
  const drain = async (): Promise<readonly JobExecution[]> => {
    const worker = jobWorker({
      driver: jobs,
      context: () => ctxOf({ role: 'worker' }),
      drainOnShutdown: false,
    });
    const done: JobExecution[] = [];
    for (let left = await queuedRows(); left > 0; left -= 1) done.push(...(await worker.tick()));
    await worker.stop('test');
    return done;
  };
  const auditOf = async (admin: AdminApp): Promise<readonly string[]> =>
    (await admin.audit.entries({ limit: 200 }))
      .filter((entry) => entry.operation === 'fact.archive' && entry.entityId !== null)
      .map((entry) => entry.outcome);
  /** One chunk, handed to a worker as the queue holds it: with names of facts, or from before those. */
  const runChunk = (admin: AdminApp, ids: readonly unknown[], factNames?: readonly string[]) =>
    runWithContext(ctxOf({ role: 'worker' }), () =>
      runBatchChunk({
        basePath: admin.basePath,
        entity: 'admin_fact_docs',
        action: 'fact.archive',
        ids: ids.map(String),
        input: '{}',
        batchId: 'b',
        index: 0,
        requestId: 'r',
        actor: { id: 'op', roles: [], permissions: [...PERMS], factNames },
      }),
    );
  const title = (row: unknown): unknown => (row as Readonly<Record<string, unknown>>)['title'];
  const refusedAtTheRequest = async (attempt: Promise<unknown>): Promise<void> => {
    try {
      await attempt;
      expect.unreachable('a batch whose rule read a fact was queued');
    } catch (error) {
      if (!isUltimateError(error)) throw error;
      expect(error.code).toBe('X_ADMIN_DENIED');
      expect(error.cause).toContain('"fact.archive"');
      expect(error.cause).toContain('"suspended"');
      expect(error.fix).toStartWith('batch: true');
    }
    expect(await queuedRows()).toBe(0);
    expect(ran).toEqual([]);
  };

  let warned: Readonly<Record<string, unknown>>[] = [];
  beforeEach(() => {
    ran.length = 0;
    warned = [];
    subscribe('log.record', ({ payload }) => {
      if (payload.message === ADMIN_BATCH_FACT_WITHHELD) warned.push(payload.fields);
    });
  });
  afterEach(() => resetInstrumentation());

  test('a rule that reads none is queued and runs, and the chunk holds names, no value', async () => {
    const admin = app(() => true);
    const ids = await insert(['a', 'b']);
    const enqueue = spyOn(jobs, 'enqueue');
    const map = { plan: 'pro-secret', friends: new Set(['zoe-secret']), gone: undefined };
    expect(await batch(admin, map, ids)).toMatchObject({ data: { queued: 2 } });
    const sent = enqueue.mock.calls.map(([request]) => request.input as AdminBatchChunk);
    enqueue.mockRestore();
    expect(sent.map((chunk) => chunk.actor.factNames)).toEqual([
      ['plan', 'friends', 'gone'],
      ['plan', 'friends', 'gone'],
    ]);
    expect(JSON.stringify(sent)).not.toContain('secret');

    expect((await drain()).map((run) => run.outcome)).toEqual(['completed', 'completed']);
    expect([...ran].sort()).toEqual([...ids].sort());
    expect(warned).toEqual([]);
  });

  test('a rule that read a fact to admit the batch is refused at the request', async () => {
    const admin = app(({ actor }) => factOf(actor, 'suspended') !== true);
    await refusedAtTheRequest(batch(admin, { suspended: false }, await insert(['a', 'b'])));
  });

  test('so is one that asks the context who the operator is, as it will on the worker', async () => {
    const admin = app(() => factOf(useContext().actor, 'suspended') !== true);
    const ids = await insert(['a', 'b']);
    const map = { suspended: false };
    const actor = userActor({ id: 'op', permissions: [...PERMS], facts: facts(map) });
    await refusedAtTheRequest(runWithContext(ctxOf({ actor }), () => batch(admin, map, ids)));
  });

  // `Object.hasOwn` tells "resolved, and nothing" from "never resolved", and is no read.
  test('a rule finds the same facts there on the worker as in the request, an undefined one too', async () => {
    const seen: string[] = [];
    const admin = app(({ actor, row }) => {
      if (row !== null)
        seen.push(`${String(title(row))}: ${Object.keys(actor?.facts ?? {}).join()}`);
      return true;
    });
    const map = { plan: 'pro', invited: undefined };
    const [one, ...more] = await insert(['inline', 'queued', 'queued']);
    expect(await batch(admin, map, [String(one)])).toMatchObject({ data: { done: 1 } });
    expect(await batch(admin, map, more)).toMatchObject({ data: { queued: 2 } });
    await drain();
    expect([...new Set(seen)]).toEqual(['inline: plan,invited', 'queued: plan,invited']);
  });

  // A chunk is JSON and holds names: on the worker a rule would read "not set" and allow the row.
  test('a fact under a symbol has no name to queue, so that batch is refused at the request', async () => {
    const admin = app(() => true);
    const held = { [Symbol('suspended')]: false } as never;
    const sent = batch(admin, held, await insert(['a', 'b']));
    await expect(sent).rejects.toMatchObject({
      code: 'X_ADMIN_DENIED',
      cause: expect.stringContaining('Symbol(suspended)'),
      fix: expect.stringMatching(/^batch: true/),
    });
    expect(await queuedRows()).toBe(0);
  });

  test('so is a `rows` scope that reads one', async () => {
    const admin = app(() => true, {
      rows: (actor) =>
        factOf(coreActorOf(actor), 'suspended') === true
          ? [{ field: 'title', op: 'eq', value: 'none' }]
          : [],
    });
    await refusedAtTheRequest(batch(admin, { suspended: false }, await insert(['a', 'b'])));
  });

  test.each([
    ['actorFact()', (actor: Actor | null) => actorFact(actor, 'suspended' as never)],
    ['actor.facts', (actor: Actor | null) => factOf(actor, 'suspended')],
    [
      'actor.facts, its throw caught',
      (actor: Actor | null) => {
        try {
          return factOf(actor, 'suspended');
        } catch {
          return false;
        }
      },
    ],
  ])(
    'a rule that reads one of a row, through %s, is refused on the worker',
    async (_label, read) => {
      const admin = app(({ actor, row }) => row === null || read(actor) !== true);
      const ids = await insert(['a', 'b']);
      expect(await batch(admin, { suspended: false }, ids)).toMatchObject({ data: { queued: 2 } });
      const runs = await drain();
      expect(ran).toEqual([]);
      expect(await auditOf(admin)).toEqual(['denied', 'denied']);
      // Nothing ran, so the job says it: the code and the fix are where a failed job is read.
      expect(runs.map((run) => run.code)).toEqual(['X_ADMIN_DENIED', 'X_ADMIN_DENIED']);
      expect(runs[0]?.error).toContain('"suspended"');
    },
  );

  test('a chunk that ran some rows completes, so no retry runs those twice, and logs the rest', async () => {
    const admin = app(
      ({ actor, row }) =>
        row === null || title(row) === 'mine' || factOf(actor, 'suspended') !== true,
    );
    const [mine, theirs] = await insert(['mine', 'theirs']);
    const rows = await runChunk(admin, [mine, theirs], ['suspended']);
    expect(rows.map((row) => row.outcome)).toEqual(['done', 'refused']);
    expect(ran).toEqual([String(mine)]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ code: 'X_ADMIN_DENIED', action: 'fact.archive' });
  });

  test('a handler that reads one fails its row: the actor it runs as is the same', async () => {
    const admin = app(() => true, {
      handle: async ({ input }) => {
        if (factOf(useContext().actor, 'suspended') === true) return;
        ran.push(String(input['id']));
      },
    });
    expect(await batch(admin, { suspended: true }, await insert(['a', 'b']))).toMatchObject({
      data: { queued: 2 },
    });
    await drain();
    expect(ran).toEqual([]);
    expect(await auditOf(admin)).toEqual(['failed', 'failed']);
    expect(warned).toHaveLength(2);
  });

  test.each([
    ['a live query', false],
    ['a scoped one', true],
  ])('a handler that reads %s gets no short list for want of one', async (_what, isScoped) => {
    // The handler refuses to act while one is open, so a list without it would let it act. The rule
    // answers about the paid one with no fact at hand.
    interface Invoice {
      readonly id: string;
      readonly team: string;
      readonly paid: boolean;
    }
    const rule = can<unknown, Invoice>(
      'admin_fact_docs:read' as never,
      ({ actor, row }) =>
        row === null || row.paid || (factOf(actor, 'teams') as ReadonlySet<string>).has(row.team),
    );
    const open = registerQuery(
      `openInvoices${String(isScoped)}`,
      query({
        input: t.object({}),
        policy: isScoped ? scoped(rule, () => []) : rule,
        live: !isScoped,
        sql: () =>
          from<Invoice>('admin_fact_invoices', [
            { id: 'i1', team: 'red', paid: true },
            { id: 'i2', team: 'red', paid: false },
          ])
            .orderBy('id')
            .limit(10),
      }),
    );
    const admin = app(() => true, {
      handle: async ({ input }) => {
        if ((await open({})).some((invoice) => !invoice.paid)) {
          throw new UltimateError({
            code: 'X_INVOICE_OPEN',
            cause: 'an invoice is open',
            fix: 'x doctor --json',
          });
        }
        ran.push(String(input['id']));
      },
    });
    const map = { teams: new Set(['red']) };
    const [one, ...more] = await insert(['a', 'b', 'c']);
    // In the request, where the fact is at hand, and on the worker, where it is not.
    await batch(admin, map, [String(one)]);
    expect(ran).toEqual([]);
    expect(await batch(admin, map, more)).toMatchObject({ data: { queued: 2 } });
    await drain();
    expect(ran).toEqual([]);
    expect(await auditOf(admin)).toEqual(['failed', 'failed', 'failed']);
  });

  describe('a service of the app that reads one', () => {
    let registered: readonly ServiceRegistration[] = [];
    beforeEach(() => {
      registered = registeredServices();
    });
    afterEach(() => restoreServices(registered));

    const caught = (actor: Actor): unknown => {
      try {
        return factOf(actor, 'suspended') ?? 'none';
      } catch {
        return 'none';
      }
    };
    test.each([
      ['as it is built', (actor: Actor) => factOf(actor, 'suspended') ?? 'none'],
      ['as it is built, its throw caught', caught],
    ])('%s is refused at the request, and by a worker that has the chunk', async (_how, read) => {
      defineService('factPlan', (ctx) => ({ suspended: read(ctx.actor) }));
      const admin = app(() => true, {
        handle: async () => {
          ran.push(String(useService<{ readonly suspended: unknown }>('factPlan').suspended));
        },
      });
      const ids = await insert(['a', 'b']);
      await refusedAtTheRequest(batch(admin, { suspended: true }, ids));
      await expect(runChunk(admin, ids, ['suspended'])).rejects.toMatchObject({
        code: 'X_ADMIN_DENIED',
        cause: expect.stringContaining('"suspended"'),
      });
      expect(ran).toEqual([]);
    });

    test('as it is called is refused, as a rule is', async () => {
      defineService('factPlan', (ctx) => ({ plan: () => factOf(ctx.actor, 'plan') ?? 'none' }));
      const admin = app(() => true, {
        handle: async ({ input }) => {
          const { plan } = useService<{ readonly plan: () => unknown }>('factPlan');
          ran.push(`${String(input['id'])}:${String(plan())}`);
        },
      });
      const ids = await insert(['a', 'b']);
      expect(await batch(admin, { plan: 'pro' }, ids)).toMatchObject({ data: { queued: 2 } });
      await drain();
      expect(ran).toEqual([]);
      expect(await auditOf(admin)).toEqual(['failed', 'failed']);
    });
  });

  test('a chunk with no names in it, as queued before they were carried, runs as it did', async () => {
    const admin = app(({ actor }) => factOf(actor, 'suspended') !== true);
    const [id] = await insert(['a']);
    const rows = await runChunk(admin, [id]);
    expect(rows.map((row) => row.outcome)).toEqual(['done']);
  });

  test('under the threshold it runs in the request, where the facts are at hand', async () => {
    const admin = app(({ actor }) => factOf(actor, 'suspended') !== true);
    const [id] = await insert(['a']);
    expect(await batch(admin, { suspended: false }, [String(id)])).toMatchObject({
      ok: true,
      data: { done: 1, queued: 0 },
    });
    expect(await batch(admin, { suspended: true }, [String(id)])).toMatchObject({ ok: false });
  });
});
