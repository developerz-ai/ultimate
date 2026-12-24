// The UNIT test `x g job` writes beside the `.job.test.ts`: the body, run by an in-process worker
// (`runJobs`) against the in-memory queue and the in-memory driver. Split from `job.ts`, which owns
// the declaration and the job-suite test — an app's coverage floor counts the unit suite alone, so
// a body only the `job` step runs is uncovered source.

import { sortedImports } from './imports';
import type { NameSet } from './naming';
import type { RowShape } from './row-shape';
import { draftOf, rowTypeImport } from './row-shape';
import { UNWRITTEN_RUN } from './unwritten';

const ID = '00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-000000000002';
const ZERO = "{ minor: 0, currency: 'USD' }";

/** The steps one run of the tenant-scoped body may take, and which test proves each. */
export interface JobBodyShape {
  /** The body reads `../repo` under the org its input names. */
  readonly scoped: boolean;
  /** The row a test may store in this slice (`sliceRowShape`), absent when it can spell none. */
  readonly row: RowShape | undefined;
  readonly feature: NameSet;
  readonly dbModule: string;
  /** What one run over a stored row proves. Absent: that the unwritten body says so. */
  readonly worked?: { readonly title: string; readonly lines: string };
}

const HEADER = (
  name: NameSet,
): string => `// ${name.camel}'s BODY, run by a worker in this process: \`runJobs\` enqueues, claims and executes
// against an in-memory queue, so what this pins is which steps one run takes and what the body
// answers. The durable guarantees — the idempotency key, the dedupe, the retry policy — are the
// job suite's, next door.`;

const UNWRITTEN_WORK = {
  title: 'a stored row is loaded, and the work nobody wrote is refused',
  lines: UNWRITTEN_RUN,
};

const storedRowTest = (
  name: NameSet,
  feature: NameSet,
  row: RowShape,
  worked: { readonly title: string; readonly lines: string },
): string => `
unitTest('${worked.title}', async ({ runJobs }) => {
  const draft = ${draftOf(row, feature, 'orgId', "'kept'", ZERO)};
  const row = await runWithContext(ctxOf({ actor: member }), () => repo.insert(draft));
  const trace = await runJobs(${name.camel}, { id: row.id, orgId });
  expect(trace.steps.load?.executions).toBe(1);
${worked.lines}
});
`;

const scopedBodyTest = (name: NameSet, shape: JobBodyShape): string => `${HEADER(name)}
${sortedImports([
  ...(shape.row !== undefined
    ? [
        "import { ctxOf, runWithContext } from '@ultimat3/core';",
        "import { testActor } from '@ultimat3/policy';",
        "import { afterEach, expect, unitTest } from '@ultimat3/testing';",
        `import { driver } from '${shape.dbModule}';`,
      ]
    : ["import { expect, unitTest } from '@ultimat3/testing';"]),
])}${
  shape.row === undefined
    ? ''
    : `${rowTypeImport(shape.row, shape.feature, '../entity')}\nimport * as repo from '../repo';`
}
import { ${name.camel} } from './${name.kebab}';

const id = '${ID}';
const orgId = '${ORG}';
${
  shape.row !== undefined
    ? `
// Who stores the row the job then reads: the body itself runs as the org its input names.
const member = testActor('member', { orgId }).actor;

// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});
`
    : ''
}
unitTest('an id nothing holds stops after the load: nothing is processed', async ({ runJobs }) => {
  // The refusal branch first. \`completed\`, not failed: a row deleted between the enqueue and
  // the run is not an error to retry five times — and the body says which of the two it was.
  const trace = await runJobs(${name.camel}, { id, orgId });
  expect(trace.executions.map((run) => run.outcome)).toEqual(['completed']);
  expect(trace.executions[0]?.result).toEqual({ skipped: true });
  expect(Object.keys(trace.steps)).toEqual(['load']);
});
${shape.row === undefined ? '' : storedRowTest(name, shape.feature, shape.row, shape.worked ?? UNWRITTEN_WORK)}`;

const neutralBodyTest = (name: NameSet): string => `${HEADER(name)}
import { expect, unitTest } from '@ultimat3/testing';
import { ${name.camel} } from './${name.kebab}';

const id = '${ID}';

unitTest('a run takes its one step, and the work nobody wrote is refused', async ({ runJobs }) => {
  const trace = await runJobs(${name.camel}, { id });
  expect(Object.keys(trace.steps)).toEqual(['process']);
${UNWRITTEN_RUN}
});
`;

/** `<name>.test.ts` for a job: its body, in the shape the slice earns. */
export const jobBodyTest = (name: NameSet, shape: JobBodyShape): string =>
  shape.scoped ? scopedBodyTest(name, shape) : neutralBodyTest(name);
