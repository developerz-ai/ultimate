// `x g job` / `x g task` — durable background work and the cron trigger that enqueues it. The
// idempotency key and the tenant are both required by the type, so the generator always emits
// both; the generated test pins them through a real driver, because a key that is not stable is a
// job that runs twice and a tenant that is not declared is a job that reads the wrong org's rows.

import { stripComments } from '@ultimat3/core';
import type { FeatureTarget } from './entity';
import { jobBodyTest, taskBodyTest } from './job-body-test';
import { queueLine, queueLiteral } from './job-queue';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import { PLACEHOLDER_DB_MODULE } from './scaffold-db-client';
import { sliceExports, sliceFoundation, sliceTakesScaffoldRow } from './slice-foundation';
import { wrapList } from './wrap';

const jobSource = (
  name: NameSet,
  queue?: string,
): string => `// ${name.camel}: multi-step durable work. Each step is retried independently and its result is
// stored under its name — step names are stable identifiers, not labels.
// \`t\` comes from @ultimat3/jobs, not @ultimat3/schema: a job file imports one package.

import { job, t } from '@ultimat3/jobs';
import * as repo from '../repo';

export const ${name.camel} = job({
  input: t.object({ id: t.uuid, orgId: t.uuid }),
  // The org this run's body acts as, derived from the job's OWN input — never from whoever
  // enqueued it, who may have changed orgs by the time a retried job settles. \`orgId\` is in the
  // input for this and no other reason: \`x g entity\` scaffolds \`tenant: 'orgId'\`, so every read
  // below is tenant-scoped. \`tenant: 'none'\` is the other spelling and it STRIPS the org, which
  // makes a tenant-scoped read fail closed with X_TENANCY_ACTOR_ORG_REQUIRED — use it only for a
  // job that touches no tenanted table.
  tenant: (input) => input.orgId,
  idempotencyKey: ({ id }) => \`${name.kebab}:\${id}\`,
  retry: { attempts: 5, backoff: 'exponential' },
${queueLine(queue)}  async run({ input, step }) {
    const row = await step.run('load', () => repo.byId(input.id));
    if (row === null) return { skipped: true };
    await step.run('process', async () => {
      await repo.list(1);
    });
    return { skipped: false };
  },
});
`;

/**
 * The other shape: this feature's own `entity.ts` names no tenant column (or names `'none'`), or
 * its `repo.ts` does not export the `byId`/`list` pair the tenant-scoped body above calls —
 * checked by `isTenantScopedSlice` against what is actually on the app's disk, never assumed. The
 * body imports neither `../entity` nor `../repo`, so it compiles whether this feature has an
 * entity yet or has one with no tenant, and `tenant: 'none'` is stated rather than defaulted so a
 * reviewer sees the decision instead of an absence.
 */
const neutralJobSource = (
  name: NameSet,
  queue?: string,
): string => `// ${name.camel}: multi-step durable work with no tenant behind it. Each step is retried
// independently and its result is stored under its name — step names are stable identifiers, not
// labels. \`t\` comes from @ultimat3/jobs, not @ultimat3/schema: a job file imports one package.

import { job, t } from '@ultimat3/jobs';

export const ${name.camel} = job({
  input: t.object({ id: t.uuid }),
  // This feature has no tenant column to derive an org from — either it has no entity yet, or its
  // entity names none. \`tenant: 'none'\` STRIPS the org from the run rather than leaving one
  // behind, so a tenant-scoped read added later fails closed with X_TENANCY_ACTOR_ORG_REQUIRED
  // instead of reading whichever org the enqueuer happened to hold. Once this feature's entity
  // declares \`tenant: 'orgId'\` and its repo exports \`byId\`/\`list\`, the next \`x g job\` in
  // this slice scaffolds the tenant-scoped shape above instead.
  tenant: 'none',
  idempotencyKey: ({ id }) => \`${name.kebab}:\${id}\`,
  retry: { attempts: 5, backoff: 'exponential' },
${queueLine(queue)}  async run({ step }) {
    await step.run('process', async () => {
      // This job's own work. No table is read here: this feature has no entity, and a generator
      // writing into a slice never invents one — \`x g entity\` declares it.
    });
    return { processed: true };
  },
});
`;

const taskSource = (
  name: NameSet,
  jobName: NameSet,
): string => `// ${name.camel}: a scheduled trigger. Tasks only enqueue jobs — the work itself is durable and
// retryable, and the schedule carries an explicit IANA time zone.

import { task } from '@ultimat3/jobs';
import { ${jobName.camel} } from '../jobs/${jobName.kebab}';

export const ${name.camel} = task({
  cron: '0 3 * * *',
  tz: 'UTC',
  // The org rides in the payload because the job DECLARES its tenant from its own input: a task
  // has no request behind it, so there is no caller whose org could be read instead.
  enqueue: () => [
    [
      ${jobName.camel},
      {
        id: '00000000-0000-4000-8000-000000000001',
        orgId: '00000000-0000-4000-8000-000000000002',
      },
    ],
  ],
});
`;

/** The task's other shape: enqueues the neutral job above, so its payload carries no `orgId`. */
const neutralTaskSource = (
  name: NameSet,
  jobName: NameSet,
): string => `// ${name.camel}: a scheduled trigger. Tasks only enqueue jobs — the work itself is durable and
// retryable, and the schedule carries an explicit IANA time zone.

import { task } from '@ultimat3/jobs';
import { ${jobName.camel} } from '../jobs/${jobName.kebab}';

export const ${name.camel} = task({
  cron: '0 3 * * *',
  tz: 'UTC',
  // No org in the payload: the job this enqueues declares \`tenant: 'none'\`, because this
  // feature's entity names no tenant column (or has none yet).
${wrapList('  ', 'enqueue: () => [', [`[${jobName.camel}, { id: '00000000-0000-4000-8000-000000000001' }]`], '],')}
});
`;

const jobTest = (
  name: NameSet,
  queue?: string,
): string => `// ${name.camel} against a real driver: enqueue, drain, assert. Retries and the dead-letter path
// are the framework's, so what this pins is that THIS job's steps run and are idempotent.
import { memoryJobDriver } from '@ultimat3/jobs';
import { beforeAll, expect, jobTest, swapAdapter } from '@ultimat3/testing';
import { ${name.camel} } from './${name.kebab}';

const id = '00000000-0000-4000-8000-000000000001';
const orgId = '00000000-0000-4000-8000-000000000002';
const input = { id, orgId };
// The key this job owes, spelled once. Named rather than inlined so the assertion below carries
// the job's own name and still fits the formatter width the app's \`lint\` step enforces.
const expectedKey = \`${name.kebab}:\${id}\`;

// The queue is a process-global adapter port, so it is swapped for this file and put back when the
// file ends, never left behind for whichever test happens to run next.
beforeAll(() => swapAdapter('jobs', memoryJobDriver()));

jobTest('${name.camel} declares a key and a retry policy', () => {
  expect(${name.camel}.kind).toBe('job');
  expect(${name.camel}.idempotencyKeyFor(input)).toBe(expectedKey);
  expect(${name.camel}.retry.attempts).toBeGreaterThan(1);
});

jobTest('${name.camel} derives the same key for the same input', () => {
  const key = ${name.camel}.idempotencyKeyFor(input);
  expect(${name.camel}.idempotencyKeyFor(input)).toBe(key);
});

jobTest('${name.camel} runs as the org its own input names', () => {
  // Not a formality: \`tenant: 'none'\` compiles just as well and strips the org, and every read in
  // this job is tenant-scoped — so this declaration is the whole of what stands between the body
  // and X_TENANCY_ACTOR_ORG_REQUIRED, or worse, another org's rows.
  expect(${name.camel}.tenantFor(input)).toBe(orgId);
});

jobTest('${name.camel} projects itself into the manifest', () => {
  const described = ${name.camel}.describe();
  expect(described.queue).toBe(${queueLiteral(queue ?? 'default')});
  expect(described.retry.attempts).toBe(5);
});

jobTest('${name.camel} enqueues once, and dedupes the retry', async () => {
  // The whole point of the key: an at-least-once caller may enqueue twice and the work still
  // happens once. \`.enqueue()\` is the one queue path — a job is never run inline.
  const first = await ${name.camel}.enqueue(input);
  expect(first.deduped).toBe(false);
  const again = await ${name.camel}.enqueue(input);
  expect(again.deduped).toBe(true);
});
`;

/** The job test's other shape: no `orgId` anywhere, and a `tenantFor` that reads `undefined`. */
const neutralJobTest = (
  name: NameSet,
  queue?: string,
): string => `// ${name.camel} against a real driver: enqueue, drain, assert. Retries and the dead-letter path
// are the framework's, so what this pins is that THIS job's steps run and are idempotent.
import { memoryJobDriver } from '@ultimat3/jobs';
import { beforeAll, expect, jobTest, swapAdapter } from '@ultimat3/testing';
import { ${name.camel} } from './${name.kebab}';

const id = '00000000-0000-4000-8000-000000000001';
const input = { id };
// The key this job owes, spelled once. Named rather than inlined so the assertion below carries
// the job's own name and still fits the formatter width the app's \`lint\` step enforces.
const expectedKey = \`${name.kebab}:\${id}\`;

// The queue is a process-global adapter port, so it is swapped for this file and put back when the
// file ends, never left behind for whichever test happens to run next.
beforeAll(() => swapAdapter('jobs', memoryJobDriver()));

jobTest('${name.camel} declares a key and a retry policy', () => {
  expect(${name.camel}.kind).toBe('job');
  expect(${name.camel}.idempotencyKeyFor(input)).toBe(expectedKey);
  expect(${name.camel}.retry.attempts).toBeGreaterThan(1);
});

jobTest('${name.camel} derives the same key for the same input', () => {
  const key = ${name.camel}.idempotencyKeyFor(input);
  expect(${name.camel}.idempotencyKeyFor(input)).toBe(key);
});

jobTest('${name.camel} declares no tenant', () => {
  // This feature's entity names no tenant column (or has none yet) — \`tenant: 'none'\` is the
  // declaration for that, and it strips one rather than inheriting the worker's, which is what
  // stands between a read added here later and X_TENANCY_ACTOR_ORG_REQUIRED, or worse, another
  // org's rows if this ever gains one.
  expect(${name.camel}.tenantFor(input)).toBeUndefined();
});

jobTest('${name.camel} projects itself into the manifest', () => {
  const described = ${name.camel}.describe();
  expect(described.queue).toBe(${queueLiteral(queue ?? 'default')});
  expect(described.retry.attempts).toBe(5);
});

jobTest('${name.camel} enqueues once, and dedupes the retry', async () => {
  // The whole point of the key: an at-least-once caller may enqueue twice and the work still
  // happens once. \`.enqueue()\` is the one queue path — a job is never run inline.
  const first = await ${name.camel}.enqueue(input);
  expect(first.deduped).toBe(false);
  const again = await ${name.camel}.enqueue(input);
  expect(again.deduped).toBe(true);
});
`;

const taskTest = (
  name: NameSet,
  jobName: NameSet,
): string => `// ${name.camel}: the schedule it declares, the timezone it declares it in, and the job it
// enqueues. A cron with no explicit IANA zone fires at a different hour twice a year.
import { memoryJobDriver } from '@ultimat3/jobs';
import { beforeAll, expect, jobTest, swapAdapter } from '@ultimat3/testing';
import { ${jobName.camel} } from '../jobs/${jobName.kebab}';
import { ${name.camel} } from './${name.kebab}';

beforeAll(() => swapAdapter('jobs', memoryJobDriver()));

jobTest('${name.camel} declares a cron with an explicit time zone', () => {
  expect(${name.camel}.kind).toBe('task');
  expect(${name.camel}.cron.split(' ')).toHaveLength(5);
  expect(${name.camel}.tz).toBe('UTC');
});

jobTest('${name.camel} enqueues exactly one job', () => {
  const pairs = ${name.camel}.entries();
  expect(pairs).toHaveLength(1);
  expect(pairs[0]?.[0]).toBe(${jobName.camel});
});

jobTest('${name.camel} describes its schedule and its jobs', () => {
  const described = ${name.camel}.describe();
  expect(described.tz).toBe('UTC');
  expect(described.jobs).toHaveLength(1);
});

jobTest('${name.camel} fires its declared entries', async () => {
  // \`.enqueue()\` is the backfill path: the declared entries, through the facade a job handle
  // uses, with no scheduler and no leader involved.
  const results = await ${name.camel}.enqueue();
  expect(results).toHaveLength(1);
  expect(results[0]?.job).toBe(${jobName.camel}.name);
});
`;

export interface JobOptions extends FeatureTarget {
  /**
   * This feature's own `entity.ts` as it stands on disk, or absent when the feature has none yet.
   * Supplied by `run` for the same reason `ActionOptions.sliceErrors` is: whether the slice is
   * tenant-scoped is a fact about THIS app, and a template that assumed `tenant: 'orgId'` wrote
   * `repo.byId`/`repo.list` calls into a feature whose repo never declared them —
   * `x g task purgeOrphans --feature links` on a `links` slice with no `orgId` produced files that
   * did not compile.
   */
  readonly sliceEntity?: string;
  /** This feature's own `repo.ts` as it stands on disk, or absent alongside `sliceEntity`. */
  readonly sliceRepo?: string;
  /**
   * A queue the app's worker serves (`servedJobQueue` over `jobs.queues`), read off the app by
   * `x g`; absent is the job's own `default`, written as no `queue:` at all.
   */
  readonly queue?: string;
}

/**
 * Whether `x g job`/`x g task` may assume the tenant-scoped shape. A feature with no `entity.ts` is
 * NOT: only `x g entity` and `x g resource` create a feature's data, and counting absent as scoped
 * made `x g task nightly` lay down an `entity('nightlies', { title, price })` that the `drift` step
 * then demanded a migration for. One that exists is trusted: it declares
 * a real, non-`'none'` `tenant`, AND its `repo.ts` actually exports the `byId`/`list` pair the
 * tenant-scoped body calls. Both have to hold — an entity that still names `tenant: 'orgId'` after
 * an author trimmed `list` out of `repo.ts` (or never generated one) is not a slice this job
 * can read through either.
 */
export function isTenantScopedSlice(
  sliceEntity: string | undefined,
  sliceRepo: string | undefined,
): boolean {
  if (sliceEntity === undefined) return false;
  const declaresTenant = /\btenant\s*:\s*'(?!none')[^']+'/.test(stripComments(sliceEntity));
  if (!declaresTenant) return false;
  if (sliceRepo === undefined) return true;
  return sliceExports(sliceRepo, 'byId') && sliceExports(sliceRepo, 'list');
}

export function jobFiles(rawName: string, target: JobOptions): readonly GeneratedFile[] {
  const name = names(rawName);
  const dir = `${target.surfaceDir}/${target.feature}/jobs`;
  const scoped = isTenantScopedSlice(target.sliceEntity, target.sliceRepo);
  return [
    // The job's steps read through `../repo`, which carries `../entity` for its row type. No
    // policy: a job has no request behind it and evaluates none, so a generated one would be a
    // file nobody asked for. `x g task` inherits this by composing `jobFiles` below.
    // Only for the tenant-scoped shape: the neutral job below reads neither module, and a slice
    // this feature does not own the tenancy of is not this generator's to scaffold an entity into.
    ...(scoped ? sliceFoundation(target, ['entity']) : []),
    {
      path: `${dir}/${name.kebab}.ts`,
      contents: scoped ? jobSource(name, target.queue) : neutralJobSource(name, target.queue),
    },
    // `.job.test.ts`, because the gate types a test by its FILENAME: a `jobTest` in a plain
    // `<name>.test.ts` runs under `unit`, and `x test job` answers X_TEST_NO_FILES in an app that
    // is full of them. Same lesson `x g route` already carries for `page.e2e.test.ts`.
    {
      path: `${dir}/${name.kebab}.job.test.ts`,
      contents: scoped ? jobTest(name, target.queue) : neutralJobTest(name, target.queue),
    },
    // And the plain `<name>.test.ts`: the BODY, on the `unit` step. The suite above pins what a
    // queue guarantees; an app's coverage floor counts the unit suite alone (`job-body-test.ts`).
    {
      path: `${dir}/${name.kebab}.test.ts`,
      contents: jobBodyTest(name, {
        scoped,
        storesRow: scoped && sliceTakesScaffoldRow(target, target.sliceEntity, target.sliceRepo),
        dbModule: target.dbModule ?? PLACEHOLDER_DB_MODULE,
      }),
    },
  ];
}

export function taskFiles(rawName: string, target: JobOptions): readonly GeneratedFile[] {
  const name = names(rawName);
  const jobName = names(`${rawName}-job`);
  const dir = `${target.surfaceDir}/${target.feature}/tasks`;
  const scoped = isTenantScopedSlice(target.sliceEntity, target.sliceRepo);
  return [
    {
      path: `${dir}/${name.kebab}.ts`,
      contents: scoped ? taskSource(name, jobName) : neutralTaskSource(name, jobName),
    },
    // A task's test is a `jobTest` too — it drives a queue — so it takes the same suffix.
    { path: `${dir}/${name.kebab}.job.test.ts`, contents: taskTest(name, jobName) },
    // The task FIRED, on the `unit` step: its `enqueue` function is otherwise run by nothing the
    // coverage floor counts.
    { path: `${dir}/${name.kebab}.test.ts`, contents: taskBodyTest(name, jobName) },
    ...jobFiles(`${rawName}-job`, target),
  ];
}
