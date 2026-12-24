// The suites `x g query` writes beside a read: the declaration's (the SQL it compiles to, the actor
// it refuses), the subscribe path of a live one, and the read executed against the in-memory
// driver. Split from `query.ts`, which owns the read itself.

import { sortedImports } from './imports';
import type { NameSet } from './naming';
import type { RowShape } from './row-shape';
import { draftOf, rowTypeImport } from './row-shape';
import { wrapImport } from './wrap';

/**
 * The one import of `../entity` a read's suite makes: the type a subscription answers, the view the
 * wire is held to, and the row type when a stored draft casts to it (a `date` column does).
 */
const entityImport = (
  feature: NameSet,
  row: RowShape,
  uses: { readonly type?: string | false; readonly view: boolean },
): string => {
  const cast = rowTypeImport(row, feature, '../entity') === '' ? [] : [feature.pascal];
  const types = [...new Set([...cast, ...(uses.type ? [uses.type] : [])])].sort();
  if (uses.view) {
    const view = `${feature.pascal}View`;
    const named = [...types.filter((one) => one !== view).map((one) => `type ${one}`), view];
    return `\n${wrapImport(named, '../entity')}`;
  }
  return types.length === 0 ? '' : `\nimport type { ${types.join(', ')} } from '../entity';`;
};

export const queryTest = (name: NameSet, feature: NameSet, shape: ReadShape): string => {
  const { live } = shape;
  const wrapper = live ? 'liveTest' : 'unitTest';
  // A one-shot query's file carries the read cases too, so it imports what they need; a live
  // query's declaration suite reads nothing and imports only its own.
  const subscribes = live && shape.row !== undefined;
  const imports = subscribes
    ? [
        "import { defineApi } from '@ultimat3/action';",
        "import { ctxOf, frozenClock, runWithContext } from '@ultimat3/core';",
        `import { afterEach, expect, ${wrapper} } from '@ultimat3/testing';`,
        `import { driver } from '${shape.dbModule}';`,
      ]
    : live
      ? [`import { expect, ${wrapper} } from '@ultimat3/testing';`]
      : readImports(shape, ['expect', wrapper]);
  const repo =
    shape.row === undefined
      ? ''
      : `${entityImport(feature, shape.row, {
          type: subscribes && rowType(feature, shape),
          view: !live && shape.view,
        })}\nimport * as repo from '../repo';`;
  return `// ${name.camel}: the shape it reads, the policy it asserts, and the actor it refuses. The read is
// declarative, so what a test can get wrong is the authz, and that is what this pins.
${sortedImports([
  ...imports,
  "import { testActor } from '@ultimat3/policy';",
  "import { sourceFor } from '@ultimat3/query';",
])}${repo}
import { ${name.camel} } from './${name.kebab}';
${live && shape.row === undefined ? '' : ORG_LINE}
// Named here because every projection needs a stable name and this file does not boot the app.
// At boot \`defineApi\` stamps the same name onto the same object.
const target = ${name.camel}.named('${name.camel}');

// Holds the grant and no org — so a denial here is the predicate deciding, not the grant.
const orgless = testActor('orgless', { permissions: ['${feature.kebab}:read'] }).actor;

${wrapper}('${name.camel} is a declared ${live ? 'live ' : ''}query', () => {
  expect(target.kind).toBe('query');
  expect(target.isLive).toBe(${String(live)});
});

${wrapper}('${name.camel} is bounded and TOTALLY ordered', async () => {
  // The SQL text is the contract an agent reads to self-correct, so assert on it, not on a
  // shape. \`sourceFor\` is the one read path — it parses the input and builds the source exactly
  // as a request does. \`actor: null\` gives the call a context of its own rather than borrowing
  // an ambient one, and \`unenforced\` states WHY the policy is skipped: the escape hatch takes a
  // written reason, never a boolean, because a boolean reads exactly like forgetting the policy.
  const source = await sourceFor(
    target,
    { limit: 50 },
    {
      actor: null,
      unenforced: 'a scaffolded test asserts the SQL text; the policy is asserted separately',
    },
  );
  const { sql } = source.toSQL();
  const text = sql.toLowerCase();
  // Newest first, as \`repo.list\` — the in-memory half of this same read — returns them.
  expect(text).toContain('order by "${defaultSort(shape).toLowerCase()}" desc');
  expect(text).toContain('limit');
  // "ordered" is not enough. Dropping the id tiebreak still leaves an ORDER BY, so asserting on
  // its presence alone would keep passing while the read went non-deterministic under ties.
  expect(text.slice(text.lastIndexOf('order by'))).toContain('id');
});

${wrapper}('the read sorts by the column it is asked for, either way', async () => {
  // The same sort the in-memory thunk applies (\`repo.list(limit, sort, dir)\`), spelled as SQL —
  // and the id tiebreak follows the direction, as the handle's does.
  const reason = 'a scaffolded test asserts the SQL text; the policy is asserted separately';
  const sqlFor = async (dir: 'asc' | 'desc') => {
    const input = { limit: 50, sort: '${otherSort(shape)}' as const, dir };
    const source = await sourceFor(target, input, { actor: null, unenforced: reason });
    return source.toSQL().sql.toLowerCase();
  };
  const asc = await sqlFor('asc');
  expect(asc).toContain('order by "${otherSort(shape).toLowerCase()}" asc');
  expect(asc).toContain('"id" asc');
  const desc = await sqlFor('desc');
  expect(desc).toContain('order by "${otherSort(shape).toLowerCase()}" desc');
  expect(desc).toContain('"id" desc');
});

${wrapper}('${name.camel} denies an orgless actor before a read', async () => {
  // \`.as()\` is the one read path with the actor swapped: validate, authorize, then read. The
  // denial lands before any SQL executes, which is why this needs no database.
  const denied = await target.as(orgless, { limit: 50 }).catch((error: unknown) => error);
  expect(denied).toBeUltimateError('X_FORBIDDEN');
});

${wrapper}('the read is offered to no agent until its tool is described', () => {
  // A tool's description is what an agent reads to decide to call it, so the read ships none.
  // Declare \`mcp: { expose: true, description: '…' }\` and \`@ultimat3/mcp\`'s \`toolFrom\` serves
  // it as a read (\`mutates: false\`), through \`.as()\` under this same policy; then flip this.
  expect(target.kind).toBe('query');
  expect(target.mcp).toBeUndefined();
});
${subscribes ? subscribeTest(name, feature, shape, shape.row) : ''}`;
};

/**
 * The REAL subscribe path, with two orgs: a sync node in this process (the `subscribe` fixture),
 * never `.as(actor)`. `.as()` installs a request context of its own, so a live source that
 * leaves its tenant to the acting actor — which is what the query above does, through
 * `repo.list` — read fine there while every real subscriber was answered `X_TENANCY_UNSCOPED`.
 * Two orgs, a snapshot and a write: the window a subscriber is served from is its own org's.
 */
const subscribeTest = (
  name: NameSet,
  feature: NameSet,
  shape: ReadShape,
  row: RowShape,
): string => `
// The module's own export under its own name, through \`defineApi\` as the boot hands it over, so
// a subscribe frame naming it reaches this declaration.
const api = defineApi({ queries: { ${name.camel} } });
const live = api.queries.${name.camel};

type Row = ${rowType(feature, shape)};

const otherOrg = '${OTHER_ORG}';

const readerOf = (org: string) =>
  testActor('reader', { orgId: org, permissions: ['${feature.kebab}:read'] }).actor;

// The request clock, so \`createdAt\` is an instant this file chose and "newest" is decidable.
const clock = frozenClock('2026-01-01T00:00:00.000Z');

const store = (org: string, title: string) => {
  const draft = ${draftOf(row, feature, 'org', 'title', ZERO)};
  const writer = ctxOf({ actor: testActor('writer', { orgId: org }).actor, clock });
  return runWithContext(writer, () => repo.insert(draft));
};

// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});

liveTest('two orgs subscribe: each is sent its own rows and writes', async ({ subscribe }) => {
  await store(orgId, 'ours');
  await store(otherOrg, 'theirs');
  // The REAL subscribe path — a sync node in this process — and never \`.as(actor)\`: that
  // installs a request context of its own, so a source read with no tenant passes there and is
  // X_TENANCY_UNSCOPED for every real subscriber.
  // ONE input for both: which org a window holds is the subscriber's, never a parameter.
  const input = { limit: 50 };
  const ours = await subscribe<Row>(live, input, readerOf(orgId));
  const theirs = await subscribe<Row>(live, input, readerOf(otherOrg));
  expect(ours.rows().map((row) => row.${shape.label})).toEqual(['ours']);
  expect(theirs.rows().map((row) => row.${shape.label})).toEqual(['theirs']);

  // A write after the snapshot reaches its own org's subscriber as a patch — placed first, the
  // order the declaration names — and nobody else's.
  clock.advance(1000);
  await store(orgId, 'ours too');
  await ours.settled();
  await theirs.settled();
  expect(ours.rows().map((row) => row.${shape.label})).toEqual(['ours too', 'ours']);
  expect(theirs.rows().map((row) => row.${shape.label})).toEqual(['theirs']);
  expect(theirs.patches()).toEqual([]);${shape.view ? NARROWED_PATCH : ''}${shape.archivable ? archivedLeaves(shape) : ''}
});
`;

/** A patch is narrowed to the snapshot's columns (`narrowRow`): the view's, never the org's. */
const NARROWED_PATCH = `
  // The patched row is narrowed to the columns the snapshot carried — the view's — so the tenant
  // column a change event holds never reaches a subscriber.
  for (const row of ours.rows()) expect(row).not.toHaveProperty('orgId');`;

/** Archiving is a write like any other: the row leaves the window it was in, for a subscriber too. */
const archivedLeaves = (shape: ReadShape): string => `
  // Archived, the newest row leaves the window: the read's own filter, applied to the patch.
  const newest = ours.rows()[0]?.id ?? '';
  const writer = ctxOf({ actor: testActor('writer', { orgId }).actor, clock });
  await runWithContext(writer, () => repo.archive(newest, clock.now()));
  await ours.settled();
  expect(ours.rows().map((row) => row.${shape.label})).toEqual(['ours']);`;

/** The row type a read answers: the slice's view, or the row when the slice declares none. */
const rowType = (feature: NameSet, shape: ReadShape): string =>
  shape.view ? `${feature.pascal}View` : feature.pascal;

/** What the stored-rows case pins about the wire: the view's keys, and never the tenant column. */
const wireShape = (feature: NameSet): string => `
  // What leaves the server is the slice's view: its keys exactly, and never the tenant column — a
  // column added to the entity reaches the wire only once the view lists it.
  for (const row of page) {
    expect(Object.keys(row).sort()).toEqual([...${feature.pascal}View.$keys].sort());
    expect(row).not.toHaveProperty('orgId');
  }`;

const ORG = '00000000-0000-4000-8000-000000000002';

/** The org the reader and its rows belong to — an actor's, never the read's input. */
const ORG_LINE = `
// The org the reader and the stored rows belong to: the ACTOR's, never a field of the input.
const orgId = '${ORG}';
`;
const OTHER_ORG = '00000000-0000-4000-8000-000000000009';
const ZERO = "{ minor: 0, currency: 'USD' }";

/** The order a call that names no sort gets, and the other one a caller may ask for. */
export const defaultSort = (shape: Pick<ReadShape, 'sorts'>): string => shape.sorts[0] ?? 'id';
const otherSort = (shape: ReadShape): string => shape.sorts[1] ?? defaultSort(shape);

/** What the read test may do with the slice the query reads. */
export interface ReadShape {
  readonly live: boolean;
  /** The row the test may store in this slice (`sliceRowShape`), absent when it can spell none. */
  readonly row: RowShape | undefined;
  /** The text column that names a row (`rowLabelOf`). Absent: none is known, and `why` says so. */
  readonly label: string | undefined;
  readonly why: string | undefined;
  /** The columns the read may sort by, its default first (`rowSortsOf`). Never empty. */
  readonly sorts: readonly string[];
  /** The rows are the ones not archived: the entity has `archivedAt` and `repo.list` filters it. */
  readonly archivable: boolean;
  /** The read answers through the slice's `<Feature>View` (`readsThroughView`). */
  readonly view: boolean;
  readonly dbModule: string;
}

/**
 * Rows, stored and read back: the case that runs the thunk AND the order the declaration puts on
 * it. Three rows a second apart, a page of two — so an order that is not newest-first, a missing
 * bound and another org's row each fail it on their own.
 */
const storedRowsTest = (feature: NameSet, shape: ReadShape, row: RowShape): string => `
const otherOrg = '${OTHER_ORG}';

// The request clock, so \`createdAt\` is an instant this file chose and "newest" is decidable.
const clock = frozenClock('2026-01-01T00:00:00.000Z');

const store = (owner: string, title: string) => {
  const draft = ${draftOf(row, feature, 'owner', 'title', ZERO)};
  const writer = ctxOf({ actor: testActor('writer', { orgId: owner }).actor, clock });
  return runWithContext(writer, () => repo.insert(draft));
};

// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});

unitTest('stored rows read back newest first, bounded, and never another org', async () => {
  for (const title of ['first', 'second', 'third']) {
    await store(orgId, title);
    clock.advance(1000);
  }
  await store(otherOrg, 'theirs');
  // The declaration's order over the repo's rows: what the SQL names on Postgres, read here
  // from the in-memory driver. A page of two is the two NEWEST, on both.
  const page = await target.as(member, { limit: 2 });
  expect(page.map((row) => row.${shape.label})).toEqual(['third', 'second']);${shape.view ? wireShape(feature) : ''}
  // The same input, an actor in the other org: its own row, and nothing of this org's.
  const outsider = testActor('outsider', { orgId: otherOrg, permissions: [read] }).actor;
  const theirs = await target.as(outsider, { limit: 50 });
  expect(theirs.map((row) => row.${shape.label})).toEqual(['theirs']);
});

unitTest('the read is one statement, however many rows it answers', async ({ statements }) => {
  await store(orgId, 'first');
  await store(orgId, 'second');
  const before = statements.count();
  await target.as(member, { limit: 50 });
  // On this driver as on Postgres: a read added per row in the handler is a third statement here.
  expect(statements.count() - before).toBe(1);
});
`;

/**
 * The READ, executed — the half of a query a declaration test never runs. `.as()` is the one read
 * path: parse, authorize, then read through the repo, which under `bun test` is the in-memory
 * driver. For a live query this is its own file, because the `.live.test.ts` beside it belongs to
 * the `live` step and an app's coverage floor counts the unit suite alone.
 *
 * Rows are stored only in a slice whose row this generator can spell (`sliceRowShape`):
 * one an author reshaped has its own columns, and the refusal and the empty read need none.
 *
 * Every actor is `testActor(…).actor` — the one fixture builder, and an `Actor`, so the stored-row
 * case builds its context from it directly.
 */
export const readCases = (
  feature: NameSet,
  shape: ReadShape,
): string => `// The read grant, named once so every line below fits the formatter's width at any feature name.
const read = '${feature.kebab}:read';

// A member of the org, holding the read grant and nothing else.
const member = testActor('member', { orgId, permissions: [read] }).actor;

unitTest('a caller with no grant is refused before the read', async () => {
  const stranger = testActor('stranger', { orgId }).actor;
  const refused = await target.as(stranger, { limit: 50 }).catch((error: unknown) => error);
  expect(refused).toBeUltimateError('X_FORBIDDEN');
});

unitTest('the read runs as its caller: an org with no rows reads empty', async () => {
  // Through the policy, the source and the repo — every line of the declaration, against the
  // in-memory driver.
  expect(await target.as(member, { limit: 50 })).toEqual([]);
});
${shape.row === undefined ? '' : storedRowsTest(feature, shape, shape.row)}`;

/** The imports the read cases need, over whatever the file they land in already imports. */
const readImports = (shape: ReadShape, testing: readonly string[]): readonly string[] => [
  ...(shape.row !== undefined
    ? ["import { ctxOf, frozenClock, runWithContext } from '@ultimat3/core';"]
    : []),
  `import { ${[...(shape.row !== undefined ? ['afterEach'] : []), ...testing].join(', ')} } from '@ultimat3/testing';`,
  ...(shape.row !== undefined ? [`import { driver } from '${shape.dbModule}';`] : []),
];

/** A live query's unit half, as its own file: the suite beside it runs on the `live` step. */
export const liveReadTest = (
  name: NameSet,
  feature: NameSet,
  shape: ReadShape,
): string => `// ${name.camel}, READ: what a caller gets back, through the repo and the in-memory driver. The
// subscription — the snapshot and the patches a write produces — is the live suite's, next door.
${sortedImports([...readImports(shape, ['expect', 'unitTest']), "import { testActor } from '@ultimat3/policy';"])}${
  shape.row === undefined
    ? ''
    : `${entityImport(feature, shape.row, { view: shape.view })}\nimport * as repo from '../repo';`
}
import { ${name.camel} } from './${name.kebab}';

const orgId = '${ORG}';

// Named here because every projection needs a stable name and this file does not boot the app.
const target = ${name.camel}.named('${name.camel}');

${readCases(feature, shape)}`;
