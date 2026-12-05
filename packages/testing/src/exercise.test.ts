// The exercise pass over a small app on the memory driver, no database: a handler that throws is
// unreached, a call out is refused and counted, a mutated handler changes the outcome, an override
// wins, an unknown override name refuses, and `off` needs a reason.

import { beforeAll, describe, expect, test } from 'bun:test';
import { action, t } from '@ultimat3/action';
import { registerActions } from '@ultimat3/action/loader';
import { isUltimateError, renderFixLiteral, UltimateError, useContext } from '@ultimat3/core';
import { expectedQueryLoop } from '@ultimat3/db';
import { database, entity, memoryDriver, text, uuid } from '@ultimat3/entity';
import { DEFAULT_RETRY, job } from '@ultimat3/jobs';
import type { NamedActor } from '@ultimat3/policy';
import { can, definePermissions, testActor } from '@ultimat3/policy';
import { from, query } from '@ultimat3/query';
import { registerQueries } from '@ultimat3/query/loader';
import { defineExercise } from './define-exercise';
import { fixedTenant } from './exercise-subjects';
import { runExercisePass } from './exercise';
import type { ExerciseRecord } from './exercise-report';
import { defineFactory } from './factories';
import type { SeedWriter } from './seed-graph-plan';
import { testName } from './test-types';

// Declared in `beforeAll`, never at module scope: a worker runs many files in one process, and the
// registry guard keeps what a file's MODULE scope declared for every later file on that worker —
// one file's names then turned strict checking on for files that declare none
// (X_PERMISSION_UNKNOWN). Declared here, they are this file's own, undone at its end.
beforeAll(() => {
  definePermissions(['exp-admin:do', 'exp-note:read', 'exp-note:write']);
});

const orgs = entity('exp_orgs', { columns: { id: uuid().primaryKey(), name: text({ max: 40 }) } });
const notes = entity('exp_notes', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid()
      .references(() => orgs.id)
      .tenant(),
    title: text({ max: 80 }),
  },
});
const driver = memoryDriver();
const db = database({ orgs, notes }, { driver });
const writer: SeedWriter = {
  insert: async ({ entity: name, row }) => {
    if (name === orgs.$name) await driver.repo(orgs).insert(row as never);
    else await driver.repo(notes).insert(row as never);
  },
  update: async () => undefined,
  // The write half reads nothing here: `tenant-proof.test.ts` proves it on a real store.
  snapshot: async (rows) => rows.map(() => 'unchanged'),
};
const roles = (tenant: string): readonly NamedActor[] => [
  { name: 'anonymous', actor: null },
  testActor('writer', { permissions: ['exp-note:write', 'exp-note:read'], orgId: tenant }),
];

const Ok = t.object({ ok: t.boolean });
let broken = false;
const refuse = (): never => {
  throw new UltimateError({ code: 'X_NOT_FOUND', cause: 'no such note', fix: 'bind a real id' });
};

const expPassCreate = action({
  input: t.object({ title: t.string.min(1).max(80) }),
  output: Ok,
  policy: can('exp-note:write'),
  async handle({ input, ctx }) {
    await db.notes.insert({ id: crypto.randomUUID(), orgId: ctx.actor.orgId ?? '', ...input });
    return { ok: true };
  },
});
const expPassRead = action({
  input: t.object({ expNoteId: t.uuid }),
  output: Ok,
  policy: can('exp-note:read'),
  async handle({ input }) {
    return (await driver.repo(notes).findById(input.expNoteId)) === null ? refuse() : { ok: true };
  },
});
const expPassThrows = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-note:write'),
  handle: () => Promise.reject(new TypeError('the handler broke')),
});
/** Every id the refusing handler below was handed: the override must name that same row. */
const boundIds: string[] = [];
const expPassBound = action({
  input: t.object({ expNoteId: t.uuid }),
  output: Ok,
  policy: can('exp-note:read'),
  handle: ({ input }) => {
    boundIds.push(input.expNoteId);
    return refuse();
  },
});
const expPassToggle = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-note:write'),
  handle: () => (broken ? Promise.reject(new TypeError('mutated')) : { ok: true }),
});
const expPassCallsOut = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-note:write'),
  async handle() {
    // Swallowed on purpose: answering anyway must not read as reached.
    await fetch('https://vendor.example.test/hook').catch(() => undefined);
    return { ok: true };
  },
});
const expPassMagic = action({
  input: t.object({ word: t.string.max(20) }),
  output: Ok,
  policy: can('exp-note:write'),
  handle: ({ input }) => (input.word === 'please' ? { ok: true } : refuse()),
});
const expPassAdmin = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-admin:do'),
  handle: () => ({ ok: true }),
});
/** Every note, then each one again by id: one statement per row — an N+1 no test names. */
const readEach = async () => {
  const page = await driver.repo(notes).findMany();
  for (const row of page.rows) await driver.repo(notes).findById(row.id);
  return { ok: true };
};
const expScaleLoop = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-note:read'),
  handle: readEach,
});
const expScaleFlat = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-note:read'),
  handle: async () => ({ ok: (await driver.repo(notes).findMany()).rows.length >= 0 }),
});
const expScaleDeclared = action({
  input: t.object({}),
  output: Ok,
  policy: can('exp-note:read'),
  handle: () => expectedQueryLoop('one lookup per note, each on its primary key', readEach),
});
/** A one-time token the server issued to ONE actor: the draw cannot forge it, the pass's state can. */
const issued = new Map<string, string>();
const expPassIssued = action({
  input: t.object({ token: t.string.max(64) }),
  output: Ok,
  policy: can('exp-note:write'),
  handle: ({ input, ctx }) => {
    const mine = issued.get(ctx.actor.id);
    issued.delete(ctx.actor.id);
    return mine !== undefined && mine === input.token ? { ok: true } : refuse();
  },
});
registerActions({
  expPassIssued,
  expScaleDeclared,
  expScaleFlat,
  expScaleLoop,
  expPassAdmin,
  expPassBound,
  expPassCallsOut,
  expPassCreate,
  expPassMagic,
  expPassRead,
  expPassThrows,
  expPassToggle,
});
registerQueries({
  expPassNotes: query({
    input: t.object({}),
    policy: can('exp-note:read'),
    sql: () => from<{ id: string }>('exp_notes', [{ id: 'a' }]).limit(5),
  }),
});
job({
  name: 'expPassJob',
  tenant: (input) => input.expOrgId,
  input: t.object({ expOrgId: t.uuid, expNoteId: t.uuid }),
  idempotencyKey: (input) => input.expNoteId,
  retry: { ...DEFAULT_RETRY, attempts: 1 },
  run: async ({ input }) => {
    if ((await driver.repo(notes).findById(input.expNoteId)) === null) refuse();
  },
});

/** Two steps, a note written between them: outside a step, wrapped in one, by `wrapped`. */
const noteJob = (name: string, wrapped: boolean) =>
  job({
    name,
    tenant: (input) => input.expOrgId,
    input: t.object({ expOrgId: t.uuid }),
    idempotencyKey: (input) => input.expOrgId,
    retry: { ...DEFAULT_RETRY, attempts: 2 },
    run: async ({ input, step }) => {
      const write = () =>
        db.notes.insert({ id: crypto.randomUUID(), orgId: input.expOrgId, title: 'audit' });
      await step.run('create', () => 'created');
      if (wrapped) await step.run('audit', async () => (await write()).id);
      else await write();
      await step.run('mail', () => 'mailed');
    },
  });
noteJob('expPassLeaky', false);
noteJob('expPassWrapped', true);

/** Each run's org and the org its input names: the binder must make the two the same. */
const workspaceRuns: { readonly org: string | undefined; readonly named: string }[] = [];
job({
  name: 'expPassWorkspace',
  // A field no id stem names (`workspace` is no entity): only reading `tenant` finds it.
  tenant: (input) => input.scope.workspace,
  input: t.object({ scope: t.object({ workspace: t.uuid }), expNoteId: t.uuid }),
  idempotencyKey: (input) => input.expNoteId,
  retry: { ...DEFAULT_RETRY, attempts: 1 },
  run: async ({ input }) => {
    workspaceRuns.push({ org: useContext().actor.orgId, named: input.scope.workspace });
    if ((await driver.repo(notes).findById(input.expNoteId)) === null) refuse();
  },
});
job({
  name: 'expPassPlatform',
  tenant: () => '7d0c4f1e-0000-4000-8000-00000000c0de',
  input: t.object({}),
  idempotencyKey: () => 'platform',
  retry: { ...DEFAULT_RETRY, attempts: 1 },
  run: async () => undefined,
});

const one = async (
  only: string,
  overrides?: Parameters<typeof defineExercise>[0],
): Promise<ExerciseRecord> => {
  const records = await runExercisePass({
    entities: [orgs, notes],
    writer,
    roles,
    only,
    ...(overrides === undefined ? {} : { overrides: defineExercise(overrides) }),
  });
  expect(records).toHaveLength(1);
  return records[0] as ExerciseRecord;
};

describe(testName('unit', 'runExercisePass'), () => {
  test('a handler that answers is reached, and its write is a statement and a row effect', async () => {
    const record = await one('expPassCreate');
    expect(record).toMatchObject({ kind: 'action', outcome: 'reached' });
    expect(record.statements).toBeGreaterThan(0);
    expect(record.effects).toContainEqual({
      kind: 'row',
      entity: 'exp_notes',
      op: 'insert',
      rows: 1,
    });
  });

  test('an id field is bound to a seeded row of the actor tenant', async () => {
    expect((await one('expPassRead')).outcome).toBe('reached');
  });

  test('a handler that throws is unreached, never reached, with the paste-ready override', async () => {
    const record = await one('expPassThrows');
    expect(record.outcome).toBe('unreached');
    expect(record.reason).toContain('TypeError');
    // Valid TS, exactly the actor the pass ran as: the paste compiles and changes nothing else.
    expect(record.override).toBe(
      'expPassThrows: { actor: testActor("writer", { permissions: ["exp-note:write", "exp-note:read"] }).actor, input: (drawn) => ({ ...drawn }) }, // testActor: @ultimat3/policy',
    );
  });

  test('the override binds the seeded row the pass bound, by its real id', async () => {
    boundIds.length = 0;
    const record = await one('expPassBound');
    expect(record.outcome).toBe('unreached');
    const [id] = boundIds;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.override).toContain(`input: (drawn) => ({ ...drawn, expNoteId: "${id}" })`);
    expect(record.override).not.toContain('<');
  });

  test('a mutated handler changes the outcome', async () => {
    expect((await one('expPassToggle')).outcome).toBe('reached');
    broken = true;
    try {
      expect((await one('expPassToggle')).outcome).toBe('unreached');
    } finally {
      broken = false;
    }
  });

  test('a call out is refused, counted, and unreached even when the handler swallows it', async () => {
    const record = await one('expPassCallsOut');
    expect(record).toMatchObject({ outcome: 'unreached', code: 'X_TEST_NETWORK_SEALED' });
    expect(record.effects).toContainEqual({
      kind: 'network',
      method: 'GET',
      host: 'vendor.example.test',
      refused: true,
    });
  });

  test('a policy no actor satisfies is refused by design, and nothing runs', async () => {
    const record = await one('expPassAdmin');
    expect(record).toMatchObject({ outcome: 'refused', statements: 0, effects: [] });
    expect(record.reason).toContain('exp-admin:do');
  });

  test('an override wins over the draw', async () => {
    expect(await one('expPassMagic')).toMatchObject({ outcome: 'unreached', code: 'X_NOT_FOUND' });
    const writerActor = testActor('writer', { permissions: ['exp-note:write'] }).actor;
    const record = await one('expPassMagic', {
      expPassMagic: {
        actor: writerActor,
        input: (drawn) => ({ ...drawn, word: 'please' }),
      },
    });
    expect(record.outcome).toBe('reached');
  });

  test('an async input is awaited, as the actor the call runs as: state the draw cannot forge', async () => {
    expect((await one('expPassIssued')).outcome).toBe('unreached');
    const issue = async (drawn: Readonly<Record<string, unknown>>) => {
      // The seated actor, read where a handler reads it: the hook runs inside the call's request.
      const { id } = useContext().actor;
      await Promise.resolve();
      const token = crypto.randomUUID();
      issued.set(id, token);
      return { ...drawn, token };
    };
    const writerActor = testActor('writer', { permissions: ['exp-note:write'] }).actor;
    const record = await one('expPassIssued', {
      expPassIssued: { actor: writerActor, input: issue },
    });
    expect(record.outcome).toBe('reached');
    // The scale sweep computes it again, per call, at both sizes.
    expect(record.scale?.verdict).toBe('flat');
  });

  test('off with a reason is recorded off; a blank reason refuses at declaration', async () => {
    expect(await one('expPassThrows', { expPassThrows: { off: 'calls a bank' } })).toMatchObject({
      outcome: 'off',
      reason: 'calls a bank',
    });
    const blank = (() => {
      try {
        defineExercise({ expPassThrows: { off: '  ' } });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(isUltimateError(blank) && blank.code).toBe('X_CONTRACT_EXERCISE_UNDECLARED');
  });

  test('an unknown override name, or an unknown only, is X_DECLARATION_UNKNOWN', async () => {
    const refused = await runExercisePass({
      entities: [orgs, notes],
      writer,
      roles,
      only: 'expPassCreate',
      overrides: defineExercise({ expPassNoSuch: { off: 'typo' } }),
    }).catch((error: unknown) => error);
    expect(isUltimateError(refused) && refused.code).toBe('X_DECLARATION_UNKNOWN');
    const unknownOnly = await one('expPassNoSuch').catch((error: unknown) => error);
    expect(isUltimateError(unknownOnly) && unknownOnly.code).toBe('X_DECLARATION_UNKNOWN');
  });

  test("defineExercise's factories reach the pass's graph", async () => {
    const titled = (index: number): string => `titled-${index}`;
    const seen: string[] = [];
    const recording: SeedWriter = {
      ...writer,
      insert: async (row) => {
        if (row.entity === 'exp_notes') seen.push(String(row.row['title']));
        await writer.insert(row);
      },
    };
    const factory = defineFactory<{ title: string }>(notes, {
      defaults: (index) => ({ title: titled(index) }),
    });
    await runExercisePass({
      entities: [orgs, notes],
      writer: recording,
      roles,
      only: 'expPassCreate',
      overrides: defineExercise({}, { factories: { exp_notes: factory } }),
    });
    // The factory's rows, beside the tenant proof's own generated canaries.
    expect(seen.filter((title) => /^titled-\d+$/.test(title)).length).toBeGreaterThan(0);
    const typo = await runExercisePass({
      entities: [orgs, notes],
      writer,
      roles,
      only: 'expPassCreate',
      overrides: defineExercise({}, { factories: { exp_note: factory } }),
    }).catch((error: unknown) => error);
    expect(isUltimateError(typo) && typo.code).toBe('X_DECLARATION_UNKNOWN');
  });

  test('a query runs as an allowed reader; a job drains, its id bound to a seeded note', async () => {
    expect(await one('expPassNotes')).toMatchObject({ kind: 'query', outcome: 'reached' });
    expect(await one('expPassJob')).toMatchObject({ kind: 'job', outcome: 'reached' });
  });

  test("a job runs in the seated tenant whatever field its tenant(input) reads; B's in B's", async () => {
    workspaceRuns.length = 0;
    const record = await one('expPassWorkspace');
    expect(record).toMatchObject({ kind: 'job', outcome: 'reached' });
    expect(record.tenant?.verdict).toBe('proven');
    expect(workspaceRuns.length).toBeGreaterThan(0);
    for (const run of workspaceRuns) expect(run.org).toBe(run.named);
    // A's control, B's legs, the scale sweep's two sized tenants: four orgs, each run in its own.
    expect(new Set(workspaceRuns.map((run) => run.org)).size).toBe(4);
  });

  test('a job whose tenant is one fixed org is unreached with the declaration as its fix', async () => {
    const record = await one('expPassPlatform');
    expect(record).toMatchObject({
      outcome: 'unreached',
      code: 'X_JOB_TENANT_MISMATCH',
      statements: 0,
      tenant: { verdict: 'unproven' },
    });
    expect(record.reason).toContain('7d0c4f1e-0000-4000-8000-00000000c0de');
    expect(record.fix).toStartWith('tenant: (input) => input.orgId');
    expect(record.fix).toContain('x exercise expPassPlatform --json');
  });

  test('a hostile job name is escaped as a code literal in the tenant repair', () => {
    const parse = new Bun.Transpiler({ loader: 'ts' });
    const name = 'e`x${1} <script>\u2028\u2029"\\';
    const failed = fixedTenant(name, 'a tenant');
    expect(failed.code).toBe('X_JOB_TENANT_MISMATCH');
    expect(failed.fix.startsWith('tenant: (input) => input.orgId')).toBe(true);
    expect(failed.fix).toContain('then: x exercise <name> --json');
    expect(failed.fix).toContain(`name: ${renderFixLiteral(name, '<job>')}`);
    expect(failed.fix).not.toContain('<script>');
    expect(failed.fix).not.toContain('\u2028');
    expect(failed.fix).not.toContain('\u2029');
    const declaration = /job\(\{ name: ("(?:[^"\\]|\\.)*") \}\)/.exec(failed.fix);
    expect(declaration).not.toBeNull();
    if (declaration === null) return;
    expect(JSON.parse(declaration[1] as string)).toBe(name);
    expect(() => parse.transformSync(`const declaration = ${declaration[1] as string};`)).not.toThrow();
  });

  test('a reached job is killed at each step boundary: an effect outside a step diverges', async () => {
    const leaky = (await one('expPassLeaky')).crash;
    expect(leaky?.verdict).toBe('diverged');
    const findings = leaky?.verdict === 'diverged' ? leaky.findings : [];
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(finding).toMatchObject({ effect: 'row:exp_notes:insert', after: 'create' });
      expect(finding.killed).toBeGreaterThan(finding.clean);
    }
    expect(findings.map((finding) => finding.boundary)).not.toContain('create');
    expect(await one('expPassWrapped')).toMatchObject({ crash: { verdict: 'held' } });
  });

  test('only a reached job is crash-proven: an action, an unreached job carry no crash', async () => {
    expect((await one('expPassCreate')).crash).toBeUndefined();
    const unreached = await one('expPassJob', { expPassJob: { actor: null, input: () => ({}) } });
    expect(unreached.outcome).toBe('unreached');
    expect(unreached.crash).toBeUndefined();
  });
});

describe(testName('unit', 'runExercisePass · scale sweep'), () => {
  test('a loop over rows in a handler is red with no test naming it: its shape grows 2 -> 8', async () => {
    const record = await one('expScaleLoop');
    expect(record.outcome).toBe('reached');
    expect(record.scale?.verdict).toBe('grows');
    const shapes = record.scale?.verdict === 'grows' ? record.scale.shapes : [];
    expect(shapes.map((shape) => shape.fingerprint)).toEqual(['exp_notes.findById']);
    expect(shapes[0]?.large).toBeGreaterThan(shapes[0]?.small ?? Number.POSITIVE_INFINITY);
  });

  test('one read of the list is flat at both sizes', async () => {
    expect((await one('expScaleFlat')).scale).toEqual({ verdict: 'flat', expected: [] });
  });

  test('a loop under expectedQueryLoop passes, its reason reported', async () => {
    const scale = (await one('expScaleDeclared')).scale;
    expect(scale?.verdict).toBe('flat');
    expect(scale?.verdict === 'flat' ? scale.expected : []).toEqual([
      expect.objectContaining({
        fingerprint: 'exp_notes.findById',
        reason: 'one lookup per note, each on its primary key',
      }),
    ]);
  });

  test('only a reached primitive is swept at two sizes', async () => {
    expect((await one('expPassThrows')).scale).toBeUndefined();
    expect((await one('expPassAdmin')).scale).toBeUndefined();
  });
});
