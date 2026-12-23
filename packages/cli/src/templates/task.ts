// `x g task` — a cron trigger and the job it enqueues. The payload is the OCCURRENCE, which is the
// one fact a schedule has: it used to be two placeholder uuids, so every tick loaded a row nothing
// holds, answered `skipped` and completed — green in the gate, and nothing ever done.

import type { JobOptions } from './job';
import { queueLine, queueLiteral } from './job-queue';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import { UNWRITTEN_IMPORT, UNWRITTEN_RUN, unwritten, unwrittenExercise } from './unwritten';

const taskSource = (
  name: NameSet,
  job: NameSet,
): string => `// ${name.camel}: a scheduled trigger. Tasks only enqueue jobs — the work itself is durable and
// retryable, and the schedule carries an explicit IANA time zone.

import { task } from '@ultimat3/jobs';
import { ${job.camel} } from '../jobs/${job.kebab}';

export const ${name.camel} = task({
  cron: '0 3 * * *',
  tz: 'UTC',
  // The occurrence being fired, never \`Date.now()\`: a tick dispatched late, or replayed after an
  // outage, is still for its own day.
  enqueue: (occurrenceMs) => {
    const at = new Date(occurrenceMs).toISOString();
    return [[${job.camel}, { at }]];
  },
});
`;

const jobSource = (
  name: NameSet,
  file: string,
  queue: string | undefined,
): string => `// ${name.camel}: what one occurrence does. Each step is retried independently and its result is
// stored under its name — step names are stable identifiers, not labels.

${UNWRITTEN_IMPORT}
import { job, t } from '@ultimat3/jobs';

export const ${name.camel} = job({
  // The instant this run is for, ISO 8601: the task hands over its occurrence.
  input: t.object({ at: t.string }),
  // A schedule has no request behind it, so there is no org to inherit. \`'none'\` STRIPS the org,
  // so a tenant-scoped read added below fails closed (X_TENANCY_ACTOR_ORG_REQUIRED). Work per org
  // is a fan-out from here: one enqueue each, onto a job whose input names its \`orgId\`.
  tenant: 'none',
  // One live run per occurrence, however often the tick is delivered.
  idempotencyKey: ({ at }) => \`${name.kebab}:\${at}\`,
  retry: { attempts: 5, backoff: 'exponential' },
${queueLine(queue)}  async run({ step }) {
    await step.run('process', async () => {
${unwritten('      ', name, file)}
    });
    return { processed: true };
  },
});
`;

const SWAP = `// The queue is a process-global adapter port, so it is swapped for this file and put back when the
// file ends, never left behind for whichever test happens to run next.
beforeAll(() => swapAdapter('jobs', memoryJobDriver()));`;

const taskSuite = (
  name: NameSet,
  job: NameSet,
): string => `// ${name.camel}: the schedule it declares, the timezone it declares it in, and the job it
// enqueues. A cron with no explicit IANA zone fires at a different hour twice a year.
import { memoryJobDriver } from '@ultimat3/jobs';
import { beforeAll, expect, jobTest, swapAdapter } from '@ultimat3/testing';
import { ${job.camel} } from '../jobs/${job.kebab}';
import { ${name.camel} } from './${name.kebab}';

${SWAP}

jobTest('${name.camel} declares a cron with an explicit time zone', () => {
  expect(${name.camel}.kind).toBe('task');
  expect(${name.camel}.cron.split(' ')).toHaveLength(5);
  expect(${name.camel}.tz).toBe('UTC');
});

jobTest('it enqueues its one job, for the occurrence it is fired for', () => {
  const at = '2026-01-02T03:00:00.000Z';
  const entries = ${name.camel}.entries(Date.parse(at));
  expect(entries).toEqual([[${job.camel}, { at }]]);
});

jobTest('${name.camel} fires its declared entries', async () => {
  // \`.enqueue()\` is the backfill path: the declared entries, through the facade a job handle
  // uses, with no scheduler and no leader involved.
  const results = await ${name.camel}.enqueue();
  expect(results).toHaveLength(1);
  expect(results[0]?.job).toBe(${job.camel}.name);
});
`;

const taskUnit = (
  name: NameSet,
  job: NameSet,
): string => `// ${name.camel}, fired: the job it queues and the payload it queues it with, claimed by a worker in
// this process. The schedule — the cron and its time zone — is the job suite's, next door.
import { expect, unitTest } from '@ultimat3/testing';
import { ${job.camel} } from '../jobs/${job.kebab}';
import { ${name.camel} } from './${name.kebab}';

unitTest('firing it queues its one job, and a worker accepts that payload', async ({ runJobs }) => {
  const queued = await ${name.camel}.enqueue();
  expect(queued.map((result) => result.job)).toEqual([${job.camel}.name]);
  expect(await runJobs.depth(${job.camel})).toBe(1);
  const trace = await runJobs.drain();
  // Past the input schema and into the body: a payload it refused would run no step.
  expect(Object.keys(trace.steps)).toEqual(['process']);
  expect(await runJobs.depth(${job.camel})).toBe(0);
});
`;

const jobSuite = (
  name: NameSet,
  queue: string | undefined,
): string => `// ${name.camel}'s durable identity: one live run per occurrence, and no org behind a schedule. The
// body is the unit suite's, next door.
import { memoryJobDriver } from '@ultimat3/jobs';
import { beforeAll, expect, jobTest, swapAdapter } from '@ultimat3/testing';
import { ${name.camel} } from './${name.kebab}';

const at = '2026-01-02T03:00:00.000Z';
const nextDay = '2026-01-03T03:00:00.000Z';

${SWAP}

jobTest('${name.camel} runs as no org, on the queue it declares', () => {
  expect(${name.camel}.tenantFor({ at })).toBeUndefined();
  expect(${name.camel}.describe().queue).toBe(${queueLiteral(queue ?? 'default')});
  expect(${name.camel}.retry.attempts).toBeGreaterThan(1);
});

jobTest('one occurrence is one run, and the next occurrence is another', async () => {
  const first = await ${name.camel}.enqueue({ at });
  expect(first.deduped).toBe(false);
  const again = await ${name.camel}.enqueue({ at });
  expect(again.deduped).toBe(true);
  const later = await ${name.camel}.enqueue({ at: nextDay });
  expect(later.deduped).toBe(false);
});
`;

const jobUnit = (
  name: NameSet,
): string => `// ${name.camel}'s BODY, run by a worker in this process against the in-memory queue: which steps one
// occurrence takes, and how it ends.
import { expect, unitTest } from '@ultimat3/testing';
import { ${name.camel} } from './${name.kebab}';

const at = '2026-01-02T03:00:00.000Z';

unitTest('a run takes its one step, and the work nobody wrote is refused', async ({ runJobs }) => {
  const trace = await runJobs(${name.camel}, { at });
  expect(Object.keys(trace.steps)).toEqual(['process']);
${UNWRITTEN_RUN}
});
`;

/** The trigger in the feature's `tasks/`, its job in `jobs/`, a job suite and a unit test for each. */
export function taskFiles(rawName: string, target: JobOptions): readonly GeneratedFile[] {
  const name = names(rawName);
  const job = names(`${rawName}-job`);
  const dir = `${target.surfaceDir}/${target.feature}`;
  const file = `${dir}/jobs/${job.kebab}.ts`;
  return [
    { path: `${dir}/tasks/${name.kebab}.ts`, contents: taskSource(name, job) },
    // A task's test is a `jobTest` too — it drives a queue — so it takes the same suffix.
    { path: `${dir}/tasks/${name.kebab}.job.test.ts`, contents: taskSuite(name, job) },
    // The task FIRED, on the `unit` step: its `enqueue` function is otherwise run by nothing the
    // coverage floor counts.
    { path: `${dir}/tasks/${name.kebab}.test.ts`, contents: taskUnit(name, job) },
    {
      path: file,
      contents: jobSource(job, file, target.queue),
      exercise: unwrittenExercise(job.camel),
    },
    { path: `${dir}/jobs/${job.kebab}.job.test.ts`, contents: jobSuite(job, target.queue) },
    { path: `${dir}/jobs/${job.kebab}.test.ts`, contents: jobUnit(job) },
  ];
}
