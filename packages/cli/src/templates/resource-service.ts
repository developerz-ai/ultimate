// `x g resource`'s service module and its test: business logic over the slice's repo, covered
// against the in-memory driver. Split from `resource.ts`, which composes the slice — this file
// owns the one module in it that holds a rule.

import { sortedImports } from './imports';
import type { GeneratedFile, NameSet } from './naming';
import type { RowShape } from './row-shape';
import { draftOf, labelOf, rowTypeImport } from './row-shape';
import { QUEUE_HELPER, QUEUE_IMPORT, QUEUE_INSTALLED } from './test-queue';
import { wrapImport } from './wrap';

const serviceSource = (
  feature: NameSet,
): string => `// Business logic for ${feature.pluralKebab}. Knows nothing about HTTP or requests, so a job and an
// action can both call it. Takes values, not a request.

import type { ${feature.pascal} } from './entity';
import { ${feature.pascal}NotFoundError } from './errors';
import * as repo from './repo';

/**
 * The repo's insert shape, never restated: a new column reaches this input without an edit here,
 * and one with a default or a nullable one stays optional (\`Insertable\`, not \`Omit<Row, …>\`).
 */
export type Create${feature.pascal}Input = repo.New${feature.pascal};

/** The row, aliased once, so every signature below reads at one width whatever the feature is
 * called — a generated file the app's own formatter rewrites is a red \`lint\` over code nobody
 * typed. */
type Row = ${feature.pascal};

export async function create(input: Create${feature.pascal}Input): Promise<Row> {
  return repo.insert(input);
}

export async function require${feature.pascal}(id: string): Promise<Row> {
  const row = await repo.byId(id);
  if (row === undefined) throw new ${feature.pascal}NotFoundError({ id });
  return row;
}

/**
 * Takes a row off the list and answers it. Archiving one twice is not a failure: the second call
 * answers the row as the first left it, with the instant it was really archived.
 */
export async function archive(id: string, at: Date): Promise<Row> {
  const row = await repo.archive(id, at);
  if (row === undefined) throw new ${feature.pascal}NotFoundError({ id });
  return row;
}
`;

/** The feature's own code, spelled once: the class throws it and the test matches on it. */
const notFoundCode = (feature: NameSet): string =>
  `X_${feature.kebab.toUpperCase().split('-').join('_')}_NOT_FOUND`;

const serviceTest = (
  feature: NameSet,
  dbModule: string,
  shape: RowShape,
): string => `// The ${feature.kebab} service against the in-memory driver, and its failure, pinned: a code an
// agent can match on, a cause naming the row, and a fix that is an instruction.
${sortedImports([
  "import { ctxOf, runWithContext } from '@ultimat3/core';",
  QUEUE_IMPORT,
  "import { testActor } from '@ultimat3/policy';",
  `import { afterEach, expect, ${QUEUE_HELPER}, unitTest } from '@ultimat3/testing';`,
  `import { driver } from '${dbModule}';`,
])}${rowTypeImport(shape, feature, './entity')}
import { ${feature.pascal}NotFoundError } from './errors';
${wrapImport(['archive', 'create', `require${feature.pascal}`], './service')}

const orgId = '00000000-0000-4000-8000-000000000002';
const absent = '00000000-0000-4000-8000-0000000000ff';
const draft = ${draftOf(shape, feature, 'orgId', "'First'")};

/** What a request is to the repo underneath: an actor, whose org every statement runs under. */
const inOrg = <T>(run: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: testActor('member', { orgId }).actor }), run);

${QUEUE_INSTALLED}
// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});

unitTest('${feature.pascal}NotFoundError carries a code, a cause and a fix', () => {
  const error = new ${feature.pascal}NotFoundError({ id: 'missing' });
  expect(error).toBeUltimateError('${notFoundCode(feature)}');
  expect(error.cause).toContain('missing');
  expect(error.fix.length).toBeGreaterThan(0);
});

unitTest('create stores the row and the lookup answers it', async () => {
  const created = await inOrg(() => create(draft));
  expect(created.${labelOf(shape)}).toBe('First');
  // \`toEqualRow\`, never \`toEqual\`: a \`.sealed()\` column is a non-enumerable property of a row.
  expect(await inOrg(() => require${feature.pascal}(created.id))).toEqualRow(created);
});

unitTest('the lookup refuses an id nothing holds', async () => {
  const lookup = inOrg(() => require${feature.pascal}(absent));
  const refused = await lookup.catch((error: unknown) => error);
  expect(refused).toBeUltimateError('${notFoundCode(feature)}');
});

unitTest('archive answers the row, and a second one keeps the first instant', async () => {
  const { id } = await inOrg(() => create(draft));
  const at = new Date('2026-01-02T00:00:00.000Z');
  expect((await inOrg(() => archive(id, at))).archivedAt).toEqual(at);
  const later = new Date('2026-01-03T00:00:00.000Z');
  expect((await inOrg(() => archive(id, later))).archivedAt).toEqual(at);
});
`;

/** `service.ts` and the test that covers it. `dbModule` is where the test resets the driver. */
export const serviceFiles = (
  feature: NameSet,
  dir: string,
  dbModule: string,
  shape: RowShape,
): readonly GeneratedFile[] => [
  { path: `${dir}/service.ts`, contents: serviceSource(feature) },
  { path: `${dir}/service.test.ts`, contents: serviceTest(feature, dbModule, shape) },
];
