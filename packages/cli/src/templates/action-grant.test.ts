// The unit test `x g action` writes into a slice whose `policy.ts` an author wrote. The failure
// first: the generated test granted `<feature>:write` and expected the handler to answer — but a
// handwritten `canBlogWrite = can('blog:publish')` needs another permission, so the test a
// generator promised to ship passing failed on the first run. The grant is read off the policy
// when it is one literal `can('<perm>')`; when it cannot be read, no assertion depends on it.

import { describe, expect, test } from 'bun:test';
import type { ExerciseEntry } from '../exercise-entry-edit';
import { INVOICE_ENTITY } from '../scaffold-fixture';
import { actionFiles } from './action';
import { policyFiles } from './policy';

const slice = { surfaceDir: 'apps/web/app', feature: 'blog' } as const;
const BOTH = "import { tag } from '@ultimat3/cache';\nexport const blogTag = tag('blog');\n";
const PUBLISH = `${BOTH}import { can } from '@ultimat3/policy';\nexport const canBlogWrite = can('blog:publish');\n`;
const COMPOSITE = `${BOTH}import { can, or } from '@ultimat3/policy';\nexport const canBlogWrite = or(can('blog:publish'), can('blog:admin'));\n`;

const sourceOf = (files: ReturnType<typeof actionFiles>, suffix: string): string => {
  const file = files.find((each) => each.path.endsWith(suffix));
  if (file === undefined || typeof file.contents !== 'string')
    return expect.unreachable(`no ${suffix} was emitted`);
  return file.contents;
};

/** The entry the contract test carries for `apps/web/exercise.ts`. */
const exerciseOf = (files: ReturnType<typeof actionFiles>): ExerciseEntry => {
  const file = files.find((each) => each.path.endsWith('.contract.test.ts'));
  const entry = file !== undefined && 'exercise' in file ? file.exercise : undefined;
  return entry ?? expect.unreachable('the contract test carries no exercise entry');
};

describe('unit · a handwritten single-permission policy: the test grants exactly that permission', () => {
  for (const mutator of [false, true]) {
    test(mutator ? 'mutator' : 'action', () => {
      const files = actionFiles('write-article', { ...slice, mutator, slicePolicy: PUBLISH });
      const unit = sourceOf(files, 'write-article.test.ts');
      expect(unit).toContain("const grant = ['blog:publish'];");
      expect(unit).not.toContain('blog:write');
      expect(unit).toContain('the handler refuses a writer in the org until its work is written');
      const contract = sourceOf(files, 'write-article.contract.test.ts');
      expect(contract).not.toContain('blog:write');
      // The test reads its exercise from apps/web/exercise.ts; the entry it carries there runs as
      // an actor holding the policy's own grant, off only until the body is written.
      expect(contract).toContain('target.contract({ exercise })');
      const entry = exerciseOf(files);
      expect(entry.value).toContain("permissions: ['blog:publish']");
      expect(entry.value).toContain("off: 'no body yet: ");
    });
  }
});

// The policy `x g policy` / `x g resource` write is the generator's own, and its write rule (the
// grant, then the input's org equals the actor's) is one a writer in the org passes: an action
// generated into that slice asserts its handler, or the scaffold's coverage floor goes red on it.
describe("unit · the generator's own policy: the action asserts its handler", () => {
  test('a slice x g policy wrote', () => {
    const written = policyFiles('blog', slice).find((file) => file.path.endsWith('/policy.ts'));
    if (written === undefined || typeof written.contents !== 'string')
      return expect.unreachable('x g policy wrote no policy.ts');
    const files = actionFiles('write-article', { ...slice, slicePolicy: written.contents });
    const unit = sourceOf(files, 'write-article.test.ts');
    expect(unit).toContain("const grant = ['blog:write'];");
    expect(unit).toContain('the handler refuses a writer in the org until its work is written');
    expect(unit).not.toMatch(/\/\/ No handler assertion/);
    const entry = exerciseOf(files).value;
    expect(entry).toContain("permissions: ['blog:write']");
    // The write rule compares the input's org with the actor's, so the exercise binds both to one.
    expect(entry).toMatch(/orgId: '[^']+'/);
    expect(entry).toContain('input: (drawn) => ({ ...drawn, orgId:');
  });
});

describe('unit · a policy whose grant cannot be read: no assertion depends on it', () => {
  for (const policy of [COMPOSITE, `${BOTH}export const canBlogWrite = makeRule();\n`]) {
    test(policy.includes('or(') ? 'or(can, can)' : 'a function call', () => {
      const files = actionFiles('write-article', { ...slice, slicePolicy: policy });
      const unit = sourceOf(files, 'write-article.test.ts');
      expect(unit).not.toContain('const grant');
      expect(unit).not.toContain('the handler refuses');
      expect(unit).toContain('is a declared action');
      expect(unit).toContain('rejects input that is not a uuid');
      expect(unit).toMatch(/\/\/ No handler assertion: .*policy\.ts/);
      // No grant to hold, so the entry skips the exercise out loud, the reason in the test's name.
      expect(exerciseOf(files).value).toContain("off: 'blog/policy.ts names no one grant");
    });
  }

  test('a slice with an entity drops its lookup tests too: they run as a writer', () => {
    const files = actionFiles('send-invoice', {
      surfaceDir: 'apps/web/app',
      feature: 'invoice',
      sliceEntity: INVOICE_ENTITY,
      slicePolicy:
        "import { tag } from '@ultimat3/cache';\nexport const invoiceTag = tag('invoice');\nexport const canInvoiceWrite = rule;\n",
    });
    const unit = sourceOf(files, 'send-invoice.test.ts');
    expect(unit).not.toContain('writer');
    expect(unit).not.toContain('repo.insert');
  });
});

describe('unit · a fresh slice is generated exactly as before', () => {
  test('byte for byte', () => {
    const now = {
      freshNoEntity: actionFiles('write-article', slice),
      freshMutator: actionFiles('write-article', { ...slice, mutator: true }),
      freshEntity: actionFiles('send-invoice', {
        surfaceDir: 'apps/web/app',
        feature: 'invoice',
        sliceEntity: INVOICE_ENTITY,
      }),
    };
    for (const [key, files] of Object.entries(now)) {
      const actions = files
        .filter((file) => file.path.includes('/actions/'))
        .map((file) => ({ path: file.path, contents: file.contents }));
      expect(actions, key).toEqual(FRESH_ACTION_OUTPUT[key] as typeof actions);
    }
  });
});

/**
 * The action generator's output for a FRESH slice (no policy.ts on disk), captured before the
 * handwritten-policy grant work, so that work is held to changing nothing here. In this file, not
 * a fixture module: the source it pins carries an X_* literal the code registry would read as
 * shipped. Regenerate only on purpose.
 */
const FRESH_ACTION_OUTPUT: Readonly<
  Record<string, readonly { readonly path: string; readonly contents: unknown }[]>
> = {
  freshNoEntity: [
    {
      path: 'apps/web/app/blog/actions/write-article.ts',
      contents:
        "// writeArticle: one mutation, server-authoritative. Input is validated before the handler runs\n// and the policy is the same object the MCP tool and the HTTP route evaluate.\n// `t` comes from @ultimat3/action, not @ultimat3/schema.\n\nimport { action, t } from '@ultimat3/action';\nimport { NotImplementedError } from '@ultimat3/core';\n// One directory up: actions live in `actions/`, the feature's errors, policy and repo are the\n// slice's own files and are shared by every action in it.\nimport { blogTag, canBlogWrite } from '../policy';\n\nexport const writeArticle = action({\n  // orgId is part of the input because the policy decides on it — authz reads the declaration,\n  // never the database.\n  input: t.object({ id: t.uuid, orgId: t.uuid }),\n  output: t.object({ id: t.uuid }),\n  policy: canBlogWrite,\n  cache: { invalidates: [blogTag] },\n  // The refusals a caller may branch on: add each code the handler comes to throw.\n  errors: [],\n  // No `mcp`: a tool's description is what an agent reads to decide to call it, and a placeholder\n  // there is worse than no tool. Write one, then `mcp: { expose: true, description: '…' }`.\n  async handle() {\n    // No lookup by id: this feature has no entity, and a generator writing into a slice never\n    // invents one. `x g entity blog` declares the table; this body is yours until then.\n    throw new NotImplementedError({\n      cause: 'writeArticle has no body: x g declared it, its work is yours',\n      fix: 'edit apps/web/app/blog/actions/write-article.ts — replace this throw with the work, then its test',\n    });\n  },\n});\n",
    },
    {
      path: 'apps/web/app/blog/actions/write-article.test.ts',
      contents:
        "// writeArticle: its declared shape, the input it refuses, and what its handler refuses — in\n// process, so all three belong to the `unit` step. The contract projections are next door.\nimport { memoryJobDriver } from '@ultimat3/jobs';\nimport { testActor } from '@ultimat3/policy';\nimport { expect, swapAdapter, unitTest } from '@ultimat3/testing';\nimport { blogTag } from '../policy';\nimport { writeArticle } from './write-article';\n\nconst id = '00000000-0000-4000-8000-000000000001';\nconst orgId = '00000000-0000-4000-8000-000000000002';\nconst input = { id, orgId };\n\n// Named here because every projection needs a stable name and this file does not boot the app.\n// At boot `defineApi` stamps the same name onto the same object, so each projection of it\n// works there with nothing to remember.\nconst target = writeArticle.named('writeArticle');\n\n// The queue an `.enqueue()` in the code under test reaches: in memory, this file's own.\nawait swapAdapter('jobs', memoryJobDriver());\n\n// Holds the grant in the org the input names: past the policy, so what answers is the handler.\nconst grant = ['blog:write'];\nconst writer = testActor('writer', { orgId, permissions: grant }).actor;\n\nunitTest('writeArticle is a declared action that invalidates its slice', () => {\n  expect(target.kind).toBe('action');\n  expect(target.describe().name).toBe('writeArticle');\n  // Without `cache: { invalidates }` every cached read of this slice serves the row as it was.\n  expect(target.describe().invalidates).toContain(blogTag.entity);\n});\n\nunitTest('writeArticle rejects input that is not a uuid', async () => {\n  await expect(target.input).toRejectInput({ ...input, id: 'not-a-uuid' });\n  await expect(target.input).toAcceptInput(input);\n});\n\nunitTest('an actor without the grant is refused before the handler runs', async () => {\n  const stranger = testActor('stranger', { orgId }).actor;\n  const refused = await target.as(stranger, input).catch((error: unknown) => error);\n  expect(refused).toBeUltimateError('X_FORBIDDEN');\n});\n\n// Loud until it is written: a 501 naming the file to edit. With the work, replace this test and\n// delete the `off` line of its entry in apps/web/exercise.ts.\nunitTest('the handler refuses a writer in the org until its work is written', async () => {\n  const refused = await target.as(writer, input).catch((error: unknown) => error);\n  expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');\n});\n",
    },
    {
      path: 'apps/web/app/blog/actions/write-article.contract.test.ts',
      contents:
        "// writeArticle: the contract every action owes, and the foreign-org actor it denies before the\n// handler runs. One declaration, every surface.\nimport { memoryJobDriver } from '@ultimat3/jobs';\nimport { testActor } from '@ultimat3/policy';\nimport { contractTest, expect, swapAdapter } from '@ultimat3/testing';\nimport { exercise } from '../../../exercise';\nimport { writeArticle } from './write-article';\n\nconst id = '00000000-0000-4000-8000-000000000001';\nconst orgId = '00000000-0000-4000-8000-000000000002';\nconst input = { id, orgId };\n\n// Named here because every projection needs a stable name and this file does not boot the app.\n// At boot `defineApi` stamps the same name onto the same object, so each projection of it\n// works there with nothing to remember.\nconst target = writeArticle.named('writeArticle');\n\n// The queue an `.enqueue()` in the code under test reaches: in memory, this file's own.\nawait swapAdapter('jobs', memoryJobDriver());\n\n// Holds the grant, wrong org. That is the interesting actor: a denial here is the predicate\n// deciding, not the permission check, so this test fails if the tenancy rule is ever dropped.\nconst outsider = testActor('outsider', {\n  orgId: '00000000-0000-4000-8000-000000000009',\n  permissions: ['blog:write'],\n}).actor;\n\ncontractTest('writeArticle passes the action contract', async () => {\n  // Four assertions the framework makes for any action, without knowing what this one does:\n  // garbage input is rejected, an anonymous actor is denied, the operation reaches the OpenAPI\n  // document, and the handler survives 16 generated legal inputs, each rolled back — run as its\n  // entry in apps/web/exercise.ts declares, the same entry `x exercise` runs.\n  for (const contract of target.contract({ exercise })) {\n    await contract.run();\n  }\n});\n\ncontractTest('writeArticle denies a foreign org', async () => {\n  // `.as()` is the one execution path with the actor swapped, so this denial is the same one\n  // HTTP, MCP and the job surface would produce — and no repo call happened to produce it.\n  const denied = await target.as(outsider, input).catch((error: unknown) => error);\n  expect(denied).toBeUltimateError('X_FORBIDDEN');\n});\n\n// No MCP tool until it is described: a placeholder description misleads the agent reading it.\ncontractTest('writeArticle projects one operation and no tool', () => {\n  expect(target.openapi().operationId).toBe('writeArticle');\n  expect(target.mcp?.expose ?? false).toBe(false);\n});\n",
    },
  ],
  freshMutator: [
    {
      path: 'apps/web/app/blog/actions/write-article.ts',
      contents:
        "// writeArticle: an action with an optimistic local twin. The local half runs against the client\n// store immediately; the server half is authoritative and reconciles on conflict.\n\nimport { mutator, t } from '@ultimat3/action';\nimport { NotImplementedError } from '@ultimat3/core';\nimport { canBlogWrite } from '../policy';\n\ninterface LocalBlog {\n  readonly id: string;\n  readonly title: string;\n  readonly pending: boolean;\n}\n\nexport const writeArticle = mutator({\n  input: t.object({ id: t.uuid, orgId: t.uuid, title: t.string }),\n  output: t.object({ id: t.uuid, title: t.string }),\n  policy: canBlogWrite,\n  // Required on a mutator (X_MUTATOR_NOT_IDEMPOTENT): the client replays this write under one\n  // Idempotency-Key after a dropped response, and the replay answers the first result.\n  idempotent: true,\n  // The refusals a caller may branch on: add each code the handler comes to throw.\n  errors: [],\n  // No `mcp` until a real description is written: see `x g action`.\n  // tx.table(name) rather than tx.blogs: the typed accessor exists only once the app\n  // augments LocalTables, and generated code cannot assume that has happened yet. The name is the\n  // entity's snake_case table, so the local twin and the server row live under one key.\n  local(tx, input) {\n    tx.table<LocalBlog>('blogs').update(input.id, {\n      title: input.title,\n      pending: true,\n    });\n  },\n  async server() {\n    // No lookup by id: this feature has no entity, and a generator writing into a slice never\n    // invents one. `x g entity blog` declares the table; this body is yours until then.\n    throw new NotImplementedError({\n      cause: 'writeArticle has no body: x g declared it, its work is yours',\n      fix: 'edit apps/web/app/blog/actions/write-article.ts — replace this throw with the work, then its test',\n    });\n  },\n  conflict: 'server-wins',\n});\n",
    },
    {
      path: 'apps/web/app/blog/actions/write-article.test.ts',
      contents:
        "// writeArticle: its declared shape, the input it refuses, and what its handler refuses — in\n// process, so all three belong to the `unit` step. The contract projections are next door.\nimport { memoryJobDriver } from '@ultimat3/jobs';\nimport { testActor } from '@ultimat3/policy';\nimport { expect, memoryLocalTx, swapAdapter, unitTest } from '@ultimat3/testing';\nimport { writeArticle } from './write-article';\n\nconst id = '00000000-0000-4000-8000-000000000001';\nconst orgId = '00000000-0000-4000-8000-000000000002';\nconst input = { id, orgId, title: 'a title' };\n\n// The client store's table: the entity's own, so the twin and the server row share one key.\nconst TABLE = 'blogs';\n\n// Named here because every projection needs a stable name and this file does not boot the app.\n// At boot `defineApi` stamps the same name onto the same object, so each projection of it\n// works there with nothing to remember.\nconst target = writeArticle.named('writeArticle');\n\n// The queue an `.enqueue()` in the code under test reaches: in memory, this file's own.\nawait swapAdapter('jobs', memoryJobDriver());\n\n// Holds the grant in the org the input names: past the policy, so what answers is the handler.\nconst grant = ['blog:write'];\nconst writer = testActor('writer', { orgId, permissions: grant }).actor;\n\nunitTest('writeArticle projects both halves and a conflict strategy', () => {\n  // The projected names mirror the declaration: local() optimistic, server() authoritative.\n  // server() routes through the same invoke() core as every other surface, so it cannot skip\n  // the input parse, the policy or the output parse.\n  expect(target.describeMutator().kind).toBe('mutator');\n  expect(target.conflict).toBe('server-wins');\n  expect(typeof target.local).toBe('function');\n  expect(typeof target.server).toBe('function');\n});\n\nunitTest('writeArticle rejects input that is not a uuid', async () => {\n  await expect(target.input).toRejectInput({ ...input, id: 'not-a-uuid' });\n  await expect(target.input).toAcceptInput(input);\n});\n\nunitTest('the local twin marks the row pending, and a replay lands in the same place', () => {\n  const store = memoryLocalTx({ [TABLE]: { [id]: { id, title: 'before', pending: false } } });\n  target.local(store.tx, input);\n  const once = store.rows(TABLE);\n  expect(once).toEqual({ [id]: { id, title: 'a title', pending: true } });\n  // A rebase replays the queued write: twice through must equal once through.\n  target.local(store.tx, input);\n  expect(store.rows(TABLE)).toEqual(once);\n});\n\nunitTest('the local twin invents no row the store never held', () => {\n  const store = memoryLocalTx();\n  target.local(store.tx, input);\n  expect(store.rows(TABLE)).toEqual({});\n});\n\nunitTest('an actor without the grant is refused before the handler runs', async () => {\n  const stranger = testActor('stranger', { orgId }).actor;\n  const refused = await target.as(stranger, input).catch((error: unknown) => error);\n  expect(refused).toBeUltimateError('X_FORBIDDEN');\n});\n\n// Loud until it is written: a 501 naming the file to edit. With the work, replace this test and\n// delete the `off` line of its entry in apps/web/exercise.ts.\nunitTest('the handler refuses a writer in the org until its work is written', async () => {\n  const refused = await target.as(writer, input).catch((error: unknown) => error);\n  expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');\n});\n",
    },
    {
      path: 'apps/web/app/blog/actions/write-article.contract.test.ts',
      contents:
        "// writeArticle: the contract every action owes, and the foreign-org actor it denies before the\n// handler runs. One declaration, every surface.\nimport { memoryJobDriver } from '@ultimat3/jobs';\nimport { testActor } from '@ultimat3/policy';\nimport { contractTest, expect, swapAdapter } from '@ultimat3/testing';\nimport { exercise } from '../../../exercise';\nimport { writeArticle } from './write-article';\n\nconst id = '00000000-0000-4000-8000-000000000001';\nconst orgId = '00000000-0000-4000-8000-000000000002';\nconst input = { id, orgId, title: 'a title' };\n\n// Named here because every projection needs a stable name and this file does not boot the app.\n// At boot `defineApi` stamps the same name onto the same object, so each projection of it\n// works there with nothing to remember.\nconst target = writeArticle.named('writeArticle');\n\n// The queue an `.enqueue()` in the code under test reaches: in memory, this file's own.\nawait swapAdapter('jobs', memoryJobDriver());\n\n// Holds the grant, wrong org. That is the interesting actor: a denial here is the predicate\n// deciding, not the permission check, so this test fails if the tenancy rule is ever dropped.\nconst outsider = testActor('outsider', {\n  orgId: '00000000-0000-4000-8000-000000000009',\n  permissions: ['blog:write'],\n}).actor;\n\ncontractTest('writeArticle passes the action contract', async () => {\n  // Four assertions the framework makes for any action, without knowing what this one does:\n  // garbage input is rejected, an anonymous actor is denied, the operation reaches the OpenAPI\n  // document, and the handler survives 16 generated legal inputs, each rolled back — run as its\n  // entry in apps/web/exercise.ts declares, the same entry `x exercise` runs.\n  for (const contract of target.contract({ exercise })) {\n    await contract.run();\n  }\n});\n\ncontractTest('writeArticle denies a foreign org', async () => {\n  // `.as()` is the one execution path with the actor swapped, so this denial is the same one\n  // HTTP, MCP and the job surface would produce — and no repo call happened to produce it.\n  const denied = await target.as(outsider, input).catch((error: unknown) => error);\n  expect(denied).toBeUltimateError('X_FORBIDDEN');\n});\n\n// No MCP tool until it is described: a placeholder description misleads the agent reading it.\ncontractTest('writeArticle projects one operation and no tool', () => {\n  expect(target.openapi().operationId).toBe('writeArticle');\n  expect(target.mcp?.expose ?? false).toBe(false);\n});\n",
    },
  ],
  freshEntity: [
    {
      path: 'apps/web/app/invoice/actions/send-invoice.ts',
      contents:
        "// sendInvoice: one mutation, server-authoritative. Input is validated before the handler runs\n// and the policy is the same object the MCP tool and the HTTP route evaluate.\n// `t` comes from @ultimat3/action, not @ultimat3/schema.\n\nimport { action, t } from '@ultimat3/action';\nimport { NotImplementedError } from '@ultimat3/core';\n// One directory up: actions live in `actions/`, the feature's errors, policy and repo are the\n// slice's own files and are shared by every action in it.\n\nimport { InvoiceNotFoundError } from '../errors';\nimport { canInvoiceWrite, invoiceTag } from '../policy';\nimport * as repo from '../repo';\n\nexport const sendInvoice = action({\n  // orgId is part of the input because the policy decides on it — authz reads the declaration,\n  // never the database.\n  input: t.object({ id: t.uuid, orgId: t.uuid }),\n  output: t.object({ id: t.uuid, title: t.string }),\n  policy: canInvoiceWrite,\n  cache: { invalidates: [invoiceTag] },\n  // The refusals a caller may branch on: add each code the handler comes to throw.\n  errors: [InvoiceNotFoundError.code],\n  // No `mcp`: a tool's description is what an agent reads to decide to call it, and a placeholder\n  // there is worse than no tool. Write one, then `mcp: { expose: true, description: '…' }`.\n  async handle({ input }) {\n    const row = await repo.byId(input.id);\n    if (row === undefined) throw new InvoiceNotFoundError({ id: input.id });\n    throw new NotImplementedError({\n      cause: 'sendInvoice has no body: x g declared it, its work is yours',\n      fix: 'edit apps/web/app/invoice/actions/send-invoice.ts — replace this throw with the work, then its test',\n    });\n  },\n});\n",
    },
    {
      path: 'apps/web/app/invoice/actions/send-invoice.test.ts',
      contents:
        "// sendInvoice: its declared shape, the input it refuses, and what its handler refuses — in\n// process, so all three belong to the `unit` step. The contract projections are next door.\nimport { driver } from '@app/db';\nimport { ctxOf, runWithContext } from '@ultimat3/core';\nimport { memoryJobDriver } from '@ultimat3/jobs';\nimport { testActor } from '@ultimat3/policy';\nimport { afterEach, expect, swapAdapter, unitTest } from '@ultimat3/testing';\nimport { invoiceTag } from '../policy';\nimport * as repo from '../repo';\nimport { sendInvoice } from './send-invoice';\n\nconst id = '00000000-0000-4000-8000-000000000001';\nconst orgId = '00000000-0000-4000-8000-000000000002';\nconst input = { id, orgId };\n\n// Named here because every projection needs a stable name and this file does not boot the app.\n// At boot `defineApi` stamps the same name onto the same object, so each projection of it\n// works there with nothing to remember.\nconst target = sendInvoice.named('sendInvoice');\n\n// The queue an `.enqueue()` in the code under test reaches: in memory, this file's own.\nawait swapAdapter('jobs', memoryJobDriver());\n\n// Holds the grant in the org the input names: past the policy, so what answers is the handler.\nconst grant = ['invoice:write'];\nconst writer = testActor('writer', { orgId, permissions: grant }).actor;\n\n// One store per process: without this, one test's rows are the next test's fixtures.\nafterEach(() => {\n  driver.reset?.();\n});\n\nunitTest('sendInvoice is a declared action that invalidates its slice', () => {\n  expect(target.kind).toBe('action');\n  expect(target.describe().name).toBe('sendInvoice');\n  // Without `cache: { invalidates }` every cached read of this slice serves the row as it was.\n  expect(target.describe().invalidates).toContain(invoiceTag.entity);\n});\n\nunitTest('sendInvoice rejects input that is not a uuid', async () => {\n  await expect(target.input).toRejectInput({ ...input, id: 'not-a-uuid' });\n  await expect(target.input).toAcceptInput(input);\n});\n\nunitTest('the handler refuses an id nothing holds', async () => {\n  const refused = await target.as(writer, input).catch((error: unknown) => error);\n  expect(refused).toBeUltimateError('X_INVOICE_NOT_FOUND');\n});\n\n// Loud until it is written: a 501 naming the file to edit. With the work, replace this test and\n// delete the `off` line of its entry in apps/web/exercise.ts.\nunitTest('its row is read once, and the work nobody wrote is refused', async ({ statements }) => {\n  const draft = { orgId, title: 'kept', price: { minor: 0, currency: 'USD' } };\n  const row = await runWithContext(ctxOf({ actor: writer }), () => repo.insert(draft));\n  const call = { id: row.id, orgId };\n  const before = statements.count();\n  const refused = await target.as(writer, call).catch((error: unknown) => error);\n  expect(refused).toBeUltimateError('X_NOT_IMPLEMENTED');\n  // Its own lookup and nothing else, on this driver as on Postgres: a read added per row is red.\n  expect(statements.count() - before).toBe(1);\n});\n",
    },
    {
      path: 'apps/web/app/invoice/actions/send-invoice.contract.test.ts',
      contents:
        "// sendInvoice: the contract every action owes, and the foreign-org actor it denies before the\n// handler runs. One declaration, every surface.\nimport { memoryJobDriver } from '@ultimat3/jobs';\nimport { testActor } from '@ultimat3/policy';\nimport { contractTest, expect, swapAdapter } from '@ultimat3/testing';\nimport { exercise } from '../../../exercise';\nimport { sendInvoice } from './send-invoice';\n\nconst id = '00000000-0000-4000-8000-000000000001';\nconst orgId = '00000000-0000-4000-8000-000000000002';\nconst input = { id, orgId };\n\n// Named here because every projection needs a stable name and this file does not boot the app.\n// At boot `defineApi` stamps the same name onto the same object, so each projection of it\n// works there with nothing to remember.\nconst target = sendInvoice.named('sendInvoice');\n\n// The queue an `.enqueue()` in the code under test reaches: in memory, this file's own.\nawait swapAdapter('jobs', memoryJobDriver());\n\n// Holds the grant, wrong org. That is the interesting actor: a denial here is the predicate\n// deciding, not the permission check, so this test fails if the tenancy rule is ever dropped.\nconst outsider = testActor('outsider', {\n  orgId: '00000000-0000-4000-8000-000000000009',\n  permissions: ['invoice:write'],\n}).actor;\n\ncontractTest('sendInvoice passes the action contract', async () => {\n  // Four assertions the framework makes for any action, without knowing what this one does:\n  // garbage input is rejected, an anonymous actor is denied, the operation reaches the OpenAPI\n  // document, and the handler survives 16 generated legal inputs, each rolled back — run as its\n  // entry in apps/web/exercise.ts declares, the same entry `x exercise` runs.\n  for (const contract of target.contract({ exercise })) {\n    await contract.run();\n  }\n});\n\ncontractTest('sendInvoice denies a foreign org', async () => {\n  // `.as()` is the one execution path with the actor swapped, so this denial is the same one\n  // HTTP, MCP and the job surface would produce — and no repo call happened to produce it.\n  const denied = await target.as(outsider, input).catch((error: unknown) => error);\n  expect(denied).toBeUltimateError('X_FORBIDDEN');\n});\n\n// No MCP tool until it is described: a placeholder description misleads the agent reading it.\ncontractTest('sendInvoice projects one operation and no tool', () => {\n  expect(target.openapi().operationId).toBe('sendInvoice');\n  expect(target.mcp?.expose ?? false).toBe(false);\n});\n",
    },
  ],
};
