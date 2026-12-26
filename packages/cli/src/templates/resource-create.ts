// `x g resource`'s create action: a real insert. It used to be `x g action`'s generic body — read a
// row by id, throw NotFound — so the route the resource named `create` could never create, and its
// input was `{ id, orgId }` while the form posted `{ title }`. The input is the entity's own view of
// the columns a caller supplies; the org comes from the actor, never from the body.

import { exerciseImportLine, memberEntry } from './action-exercise';
import { sortedImports } from './imports';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import type { RowShape } from './row-shape';
import { draftProperties, labelOf, rowTypeImport } from './row-shape';
import { QUEUE_HELPER, QUEUE_IMPORT, QUEUE_INSTALLED } from './test-queue';
import { wrapImport, wrapList } from './wrap';

/** What a caller sends, as a test spells it: the draft without the org the server writes. */
const inputOf = (shape: RowShape, feature: NameSet): string =>
  `{ ${draftProperties(shape, feature, `'A ${feature.kebab}'`).join(', ')} }`;

const createSource = (
  feature: NameSet,
  shape: RowShape,
): string => `// create${feature.pascal}: inserts one ${feature.kebab} in the caller's org and returns it.
// The input is a view of the entity's own columns, so a column added there is one edit here —
// the list below — and never a second schema to keep in step.

import { action } from '@ultimat3/action';
import type { Actor } from '@ultimat3/core';
import { tenancyActorOrgRequired } from '@ultimat3/entity';
${wrapImport([`${feature.pascal}View`, feature.camel], '../entity')}
${wrapImport([`can${feature.pascal}Create`, `${feature.camel}Tag`], '../policy')}
import * as service from '../service';

/** What a caller supplies. \`id\`, \`orgId\` and \`createdAt\` are the server's to write. */
${wrapList(
  '',
  `export const Create${feature.pascal}Input = ${feature.camel}.$view([`,
  shape.columns.map((column) => `'${column.name}'`),
  ']);',
)}

/**
 * The org a row is written under: the actor's, never the body's. The policy already refused an
 * actor with none, so inside \`handle\` this is that fact for the type checker — and the
 * framework's own refusal if a caller ever reaches the service around the policy.
 */
export const orgOf = (actor: Actor): string => {
  if (typeof actor.orgId === 'string' && actor.orgId !== '') return actor.orgId;
  throw tenancyActorOrgRequired({
    entityName: '${feature.camel}',
    operation: 'create',
    actorId: actor.id,
    actorKind: actor.kind,
  });
};

export const create${feature.pascal} = action({
  input: Create${feature.pascal}Input,
  output: ${feature.pascal}View,
  policy: can${feature.pascal}Create,
  cache: { invalidates: [${feature.camel}Tag] },
  // No \`mcp\`: an MCP tool's description IS what an agent reads to decide to call it, and a
  // placeholder there is worse than no tool. Write one, then \`mcp: { expose: true, description }\`.
  async handle({ input, ctx }) {
    return service.create({ ...input, orgId: orgOf(ctx.actor) });
  },
});
`;

const ORG = '00000000-0000-4000-8000-000000000002';

/** Without its label the input is refused, whatever else the row holds. */
const rejectedInput = (shape: RowShape): string => {
  const label = labelOf(shape);
  const rest = shape.columns.filter((column) => column.name !== label && !column.nullable);
  const first = rest[0]?.name;
  const without = first === undefined ? '{}' : `{ ${first}: input.${first} }`;
  return `  await expect(target.input).toRejectInput(${without});`;
};

const createUnitTest = (
  feature: NameSet,
  dbModule: string,
  shape: RowShape,
): string => `// create${feature.pascal}: its declared shape, the input it refuses, and the row its handler
// writes — against the in-memory driver, so all three belong to the \`unit\` step.
${sortedImports([
  QUEUE_IMPORT,
  "import { testActor } from '@ultimat3/policy';",
  `import { afterEach, expect, ${QUEUE_HELPER}, unitTest } from '@ultimat3/testing';`,
  `import { driver } from '${dbModule}';`,
])}${rowTypeImport(shape, feature, '../entity')}
import { create${feature.pascal}, orgOf } from './create-${feature.kebab}';

const target = create${feature.pascal}.named('create${feature.pascal}');
const input = ${inputOf(shape, feature)};
const orgId = '${ORG}';

// Holds the grant and an org: past the policy, so what answers is the handler.
const grant = ['${feature.kebab}:write'];
const writer = testActor('writer', { orgId, permissions: grant }).actor;
const orgless = testActor('orgless', { permissions: grant }).actor;

${QUEUE_INSTALLED}
// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});

unitTest('create${feature.pascal} is a declared action', () => {
  expect(target.kind).toBe('action');
  expect(target.describe().name).toBe('create${feature.pascal}');
});

unitTest('create${feature.pascal} takes the columns a caller supplies', async () => {
  await expect(target.input).toAcceptInput(input);
${rejectedInput(shape)}
});

unitTest('the handler writes the row and answers its view', async () => {
  const created = await target.as(writer, input);
  expect(created).toMatchObject(input);
  // The view, not the row: the tenant is the caller's context, never the client's data.
  expect(created).not.toHaveProperty('orgId');
});

unitTest('orgOf answers the org of the actor, and refuses an actor with none', () => {
  expect(orgOf(writer)).toBe(orgId);
  let refused: unknown;
  try {
    orgOf(orgless);
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeUltimateError('X_TENANCY_ACTOR_ORG_REQUIRED');
});
`;

const createContractTest = (
  feature: NameSet,
  shape: RowShape,
  /** The line importing `apps/web/exercise.ts`'s export, relative to this test. */
  exerciseImport: string,
): string => `// create${feature.pascal}: the contract every action owes, and the orgless actor it denies before
// the handler runs — the org a row is written under is the actor's, so an actor with none is refused.
${QUEUE_IMPORT}
import { testActor } from '@ultimat3/policy';
import { contractTest, expect, ${QUEUE_HELPER} } from '@ultimat3/testing';
${exerciseImport}${rowTypeImport(shape, feature, '../entity')}
import { create${feature.pascal} } from './create-${feature.kebab}';

const target = create${feature.pascal}.named('create${feature.pascal}');
const input = ${inputOf(shape, feature)};

// Holds the grant and belongs to no org: the denial is the predicate deciding, not the grant.
const orgless = testActor('orgless', { permissions: ['${feature.kebab}:write'] }).actor;
// And one that holds both, so the refusal above is not simply "every actor is refused".
const writer = testActor('writer', {
  orgId: '${ORG}',
  permissions: ['${feature.kebab}:write'],
}).actor;

${QUEUE_INSTALLED}
contractTest('create${feature.pascal} passes the action contract', async () => {
  // The fourth assertion runs the handler on 16 generated legal inputs, each inside a transaction
  // that rolls back, as its entry in apps/web/exercise.ts declares — the one \`x exercise\` runs.
  for (const contract of target.contract({ exercise })) await contract.run();
});

contractTest('create${feature.pascal} needs an actor with an org', async () => {
  expect(await target.as(orgless, input).catch((error: unknown) => error)).toBeUltimateError(
    'X_FORBIDDEN',
  );
  await expect(target.policy).not.toDenyPolicy({ actor: writer, input });
});

contractTest('create${feature.pascal} projects one operation', () => {
  expect(target.openapi().operationId).toBe('create${feature.pascal}');
});
`;

/** The create action and its two suites, under `<slice>/actions/create-<feature>`. */
export function resourceCreateFiles(
  rawName: string,
  sliceDir: string,
  dbModule: string,
  shape: RowShape,
): readonly GeneratedFile[] {
  const feature = names(rawName);
  const dir = `${sliceDir}/actions`;
  return [
    { path: `${dir}/create-${feature.kebab}.ts`, contents: createSource(feature, shape) },
    {
      path: `${dir}/create-${feature.kebab}.test.ts`,
      contents: createUnitTest(feature, dbModule, shape),
    },
    {
      path: `${dir}/create-${feature.kebab}.contract.test.ts`,
      contents: createContractTest(feature, shape, exerciseImportLine(dir)),
      // A writer in one org: the create writes under the actor's org, so no input names one.
      exercise: memberEntry(`create${feature.pascal}`, `${feature.kebab}:write`, {
        org: ORG,
      }),
    },
  ];
}
