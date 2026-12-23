// `x g job` — durable background work. The idempotency key and the tenant are both required by the
// type, so the generator always emits both; the generated test pins them through a real driver,
// because a key that is not stable is a job that runs twice and a tenant that is not declared is a
// job that reads the wrong org's rows. The cron trigger that enqueues one is `task.ts`.

import { stripComments } from '@ultimat3/core';
import type { FeatureTarget } from './entity';
import { jobBodyTest } from './job-body-test';
import { queueLine, queueLiteral } from './job-queue';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import { PLACEHOLDER_DB_MODULE } from './scaffold-db-client';
import { sliceExports, sliceFoundation, sliceRowShape } from './slice-foundation';
import { UNWRITTEN_IMPORT, unwritten, unwrittenExercise } from './unwritten';

const jobSource = (
  name: NameSet,
  file: string,
  queue?: string,
): string => `// ${name.camel}: multi-step durable work. Each step is retried independently and its result is
// stored under its name — step names are stable identifiers, not labels.
// \`t\` comes from @ultimat3/jobs, not @ultimat3/schema.

${UNWRITTEN_IMPORT}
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
${unwritten('      ', name, file)}
    });
    return { skipped: false };
  },
});
`;

/**
 * The other shape: this feature's own `entity.ts` names no tenant column (or names `'none'`), or
 * its `repo.ts` does not export the `byId` the tenant-scoped body above calls — checked by `isTenantScopedSlice` against what is actually on the app's disk, never assumed. The
 * body imports neither `../entity` nor `../repo`, so it compiles whether this feature has an
 * entity yet or has one with no tenant, and `tenant: 'none'` is stated rather than defaulted so a
 * reviewer sees the decision instead of an absence.
 */
const neutralJobSource = (
  name: NameSet,
  file: string,
  queue?: string,
): string => `// ${name.camel}: multi-step durable work with no tenant behind it. Each step is retried
// independently and its result is stored under its name — step names are stable identifiers, not
// labels. \`t\` comes from @ultimat3/jobs, not @ultimat3/schema.

${UNWRITTEN_IMPORT}
import { job, t } from '@ultimat3/jobs';

export const ${name.camel} = job({
  input: t.object({ id: t.uuid }),
  // This feature has no tenant column to derive an org from — either it has no entity yet, or its
  // entity names none. \`tenant: 'none'\` STRIPS the org from the run rather than leaving one
  // behind, so a tenant-scoped read added later fails closed with X_TENANCY_ACTOR_ORG_REQUIRED
  // instead of reading whichever org the enqueuer happened to hold. Once this feature's entity
  // declares \`tenant: 'orgId'\` and its repo exports \`byId\`, the next \`x g job\` in
  // this slice scaffolds the tenant-scoped shape above instead.
  tenant: 'none',
  idempotencyKey: ({ id }) => \`${name.kebab}:\${id}\`,
  retry: { attempts: 5, backoff: 'exponential' },
${queueLine(queue)}  async run({ step }) {
    await step.run('process', async () => {
      // No table is read here: this feature has no entity, and a generator writing into a slice
      // never invents one — \`x g entity\` declares it.
${unwritten('      ', name, file)}
    });
    return { processed: true };
  },
});
`;

/** The `job` step's suite: the key, the retry policy, the tenant and the dedupe. */
export const jobTest = (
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

export interface JobOptions extends FeatureTarget {
  /**
   * This feature's own `entity.ts` as it stands on disk, or absent when the feature has none yet.
   * Supplied by `run` for the same reason `ActionOptions.sliceErrors` is: whether the slice is
   * tenant-scoped is a fact about THIS app, and a template that assumed `tenant: 'orgId'` wrote a
   * `repo.byId` call into a feature whose repo never declared it — `x g job purgeOrphans --feature
   * links` on a `links` slice with no `orgId` produced files that did not compile.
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
 * Whether `x g job` may assume the tenant-scoped shape. A feature with no `entity.ts` is
 * NOT: only `x g entity` and `x g resource` create a feature's data, and counting absent as scoped
 * made `x g job nightly` lay down an `entity('nightlies', { title, price })` that the `drift` step
 * then demanded a migration for. One that exists is trusted: it declares a real, non-`'none'`
 * `tenant`, AND its `repo.ts` actually exports the `byId` the tenant-scoped body calls. Both have
 * to hold — an entity that still names `tenant: 'orgId'` after an author trimmed `byId` out of
 * `repo.ts` (or never generated one) is not a slice this job can read through either.
 */
export function isTenantScopedSlice(
  sliceEntity: string | undefined,
  sliceRepo: string | undefined,
): boolean {
  if (sliceEntity === undefined) return false;
  const declaresTenant = /\btenant\s*:\s*(['"`])(?!none\1)[^'"`]+\1/.test(
    stripComments(sliceEntity),
  );
  if (!declaresTenant) return false;
  if (sliceRepo === undefined) return true;
  return sliceExports(sliceRepo, 'byId');
}

export function jobFiles(rawName: string, target: JobOptions): readonly GeneratedFile[] {
  const name = names(rawName);
  const dir = `${target.surfaceDir}/${target.feature}/jobs`;
  const file = `${dir}/${name.kebab}.ts`;
  const scoped = isTenantScopedSlice(target.sliceEntity, target.sliceRepo);
  return [
    // The job's steps read through `../repo`, which carries `../entity` for its row type. No
    // policy: a job has no request behind it and evaluates none, so a generated one would be a
    // file nobody asked for.
    // Only for the tenant-scoped shape: the neutral job below reads neither module, and a slice
    // this feature does not own the tenancy of is not this generator's to scaffold an entity into.
    ...(scoped ? sliceFoundation(target, ['entity']) : []),
    {
      path: file,
      contents: scoped
        ? jobSource(name, file, target.queue)
        : neutralJobSource(name, file, target.queue),
      exercise: unwrittenExercise(name.camel),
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
        row: scoped ? sliceRowShape(target, target.sliceEntity, target.sliceRepo) : undefined,
        feature: names(target.feature),
        dbModule: target.dbModule ?? PLACEHOLDER_DB_MODULE,
      }),
    },
  ];
}
