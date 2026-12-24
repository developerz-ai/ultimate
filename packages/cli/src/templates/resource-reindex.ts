// `x g resource`'s reindex job, with a body: it refreshes what is derived from one row, which in a
// fresh slice is its cached reads. Not `x g job`'s throw (`unwritten.ts`): this job ships in every
// `x new` app, and a scaffold that ships an unwritten job ships a red gate.

import { jobTest } from './job';
import { jobBodyTest } from './job-body-test';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import type { RowShape } from './row-shape';

const reindexSource = (
  name: NameSet,
  feature: NameSet,
): string => `// ${name.camel}: refreshes what is derived from one ${feature.kebab} after a write no action made — an
// import, a backfill, a fix in SQL. An action declares \`cache: { invalidates }\`; those cannot, so
// every cached read of the slice would go on serving the row as it was.
// \`t\` comes from @ultimat3/jobs, not @ultimat3/schema.

import { invalidateTags } from '@ultimat3/cache';
import { job, t } from '@ultimat3/jobs';
import { ${feature.camel}Tag } from '../policy';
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
  async run({ input, step }) {
    // Each step is retried on its own and its result is stored under its name: a name is a stable
    // identifier, not a label.
    const row = await step.run('load', () => repo.byId(input.id));
    if (row === null) return { skipped: true };
    // Every tier, every replica. A search index of your own is the next step here: declare a column
    // \`.searchable()\` and hand \`searchIndex()\` this row's document.
    const { tags } = await step.run('refresh', () => invalidateTags([${feature.camel}Tag]));
    return { skipped: false, tags };
  },
});
`;

/** The job and its two suites, under `<slice>/jobs/reindex-<feature>`. */
export function resourceReindexFiles(
  rawName: string,
  sliceDir: string,
  dbModule: string,
  shape: RowShape,
): readonly GeneratedFile[] {
  const feature = names(rawName);
  const name = names(`reindex-${feature.kebab}`);
  const dir = `${sliceDir}/jobs`;
  return [
    { path: `${dir}/${name.kebab}.ts`, contents: reindexSource(name, feature) },
    { path: `${dir}/${name.kebab}.job.test.ts`, contents: jobTest(name) },
    {
      path: `${dir}/${name.kebab}.test.ts`,
      contents: jobBodyTest(name, {
        scoped: true,
        row: shape,
        feature,
        dbModule,
        worked: {
          title: 'a stored row is loaded, and the cached reads of its slice drop',
          lines: `  expect(trace.steps.refresh?.executions).toBe(1);
  // The slice's one tag: what its cached reads and its routes are held under.
  const tags = ['${feature.kebab}'];
  expect(trace.executions[0]?.result).toEqual({ skipped: false, tags });`,
        },
      }),
    },
  ];
}
