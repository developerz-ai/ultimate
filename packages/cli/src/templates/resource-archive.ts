// `x g resource`'s archive action: it archives. It used to be `x g action`'s generic body (read a row
// by id, answer it), so the route the resource named `archive` changed nothing and said it had.
// The row keeps `archivedAt`; the list and its live query read the rows where it is null.

import { actionExerciseEntry, exerciseImportLine } from './action-exercise';
import { actionContractTest } from './action-tests';
import { sortedImports } from './imports';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import type { RowShape } from './row-shape';
import { draftOf, rowTypeImport } from './row-shape';
import { QUEUE_HELPER, QUEUE_IMPORT, QUEUE_INSTALLED } from './test-queue';
import { wrapImport } from './wrap';

const ID = '00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-000000000002';

const archiveSource = (
  name: NameSet,
  feature: NameSet,
): string => `// ${name.camel}: takes one ${feature.kebab} off the list and answers it. Nothing is deleted: the row
// keeps the instant it was archived, and the list reads the rows that have none.
// \`t\` comes from @ultimat3/action, not @ultimat3/schema: an action file imports one package.

import { action, t } from '@ultimat3/action';
import { ${feature.pascal}View } from '../entity';
import { ${feature.pascal}NotFoundError } from '../errors';
${wrapImport([`can${feature.pascal}Write`, `${feature.camel}Tag`], '../policy')}
import * as service from '../service';

export const ${name.camel} = action({
  // orgId is part of the input because the policy decides on it — authz reads the declaration,
  // never the database.
  input: t.object({ id: t.uuid, orgId: t.uuid }),
  output: ${feature.pascal}View,
  policy: can${feature.pascal}Write,
  cache: { invalidates: [${feature.camel}Tag] },
  // The refusals a caller may branch on: add each code the handler comes to throw.
  errors: [${feature.pascal}NotFoundError.code],
  // No \`mcp\`: a tool's description is what an agent reads to decide to call it, and a placeholder
  // there is worse than no tool. Write one, then \`mcp: { expose: true, description: '…' }\`.
  async handle({ input, ctx }) {
    // The request's clock, never \`Date.now()\`: a test names the instant it archives at.
    return service.archive(input.id, ctx.now());
  },
});
`;

const archiveUnitTest = (
  name: NameSet,
  feature: NameSet,
  dbModule: string,
  shape: RowShape,
): string => `// ${name.camel}: its declared shape, the input it refuses, and what archiving does to the row and
// to the list — against the in-memory driver, so all of it belongs to the \`unit\` step.
${sortedImports([
  "import { ctxOf, runWithContext } from '@ultimat3/core';",
  QUEUE_IMPORT,
  "import { testActor } from '@ultimat3/policy';",
  `import { afterEach, expect, ${QUEUE_HELPER}, unitTest } from '@ultimat3/testing';`,
  `import { driver } from '${dbModule}';`,
])}${rowTypeImport(shape, feature, '../entity')}
import { ${feature.camel}Tag } from '../policy';
import * as repo from '../repo';
import { ${name.camel} } from './${name.kebab}';

const id = '${ID}';
const orgId = '${ORG}';
const input = { id, orgId };

// Named here because every projection needs a stable name and this file does not boot the app.
const target = ${name.camel}.named('${name.camel}');

// Holds the grant in the org the input names: past the policy, so what answers is the handler.
const grant = ['${feature.kebab}:write'];
const writer = testActor('writer', { orgId, permissions: grant }).actor;

${QUEUE_INSTALLED}
/** What a request is to the repo underneath: an actor, whose org every statement runs under. */
const inOrg = <T>(run: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: writer }), run);

const store = (title: string) => {
  const draft = ${draftOf(shape, feature, 'orgId', 'title')};
  return inOrg(() => repo.insert(draft));
};

// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});

unitTest('${name.camel} is a declared action that invalidates its slice', () => {
  expect(target.kind).toBe('action');
  expect(target.describe().name).toBe('${name.camel}');
  // Without \`cache: { invalidates }\` every cached read of this slice still lists the row.
  expect(target.describe().invalidates).toContain(${feature.camel}Tag.entity);
});

unitTest('${name.camel} rejects input that is not a uuid', async () => {
  await expect(target.input).toRejectInput({ ...input, id: 'not-a-uuid' });
  await expect(target.input).toAcceptInput(input);
});

unitTest('the handler refuses an id nothing holds', async () => {
  const refused = await target.as(writer, input).catch((error: unknown) => error);
  expect(refused).toBeUltimateError('X_${feature.kebab.toUpperCase().split('-').join('_')}_NOT_FOUND');
});

unitTest('an archived row leaves the list and is still there by id', async () => {
  const kept = await store('kept');
  const row = await store('archived');
  const answer = await target.as(writer, { id: row.id, orgId });
  expect(answer.archivedAt).toBeInstanceOf(Date);
  // The view, not the row: the tenant is the caller's context, never the client's data.
  expect(answer).not.toHaveProperty('orgId');
  expect((await inOrg(() => repo.list())).map((one) => one.id)).toEqual([kept.id]);
  expect((await inOrg(() => repo.byId(row.id)))?.archivedAt).toEqual(answer.archivedAt);
});

unitTest('archiving twice answers the first instant', async () => {
  const row = await store('archived');
  const first = await target.as(writer, { id: row.id, orgId });
  const second = await target.as(writer, { id: row.id, orgId });
  expect(second.archivedAt).toEqual(first.archivedAt);
});
`;

/** The archive action and its two suites, under `<slice>/actions/archive-<feature>`. */
export function resourceArchiveFiles(
  rawName: string,
  sliceDir: string,
  dbModule: string,
  shape: RowShape,
): readonly GeneratedFile[] {
  const feature = names(rawName);
  const name = names(`archive-${feature.kebab}`);
  const dir = `${sliceDir}/actions`;
  return [
    { path: `${dir}/${name.kebab}.ts`, contents: archiveSource(name, feature) },
    {
      path: `${dir}/${name.kebab}.test.ts`,
      contents: archiveUnitTest(name, feature, dbModule, shape),
    },
    {
      path: `${dir}/${name.kebab}.contract.test.ts`,
      contents: actionContractTest(name, feature, false, true, true, exerciseImportLine(dir)),
      // The policy this run writes: the grant, in the org the input names.
      exercise: actionExerciseEntry(name.camel, `${feature.kebab}:write`, true, feature.kebab),
    },
  ];
}
