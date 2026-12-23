// The two suites `x g entity` writes beside the table: the declaration's (`entity.test.ts`) and the
// repo's (`repo.test.ts`, against the in-memory driver). Split from `entity.ts`, which owns the
// declaration and the repo themselves.

import type { EntityStems } from './entity-module';
import { sortedImports } from './imports';
import type { NameSet } from './naming';
import { names } from './naming';
import type { RowShape } from './row-shape';
import { draftOf, labelOf, rowProperties, rowTypeImport, viewKeys } from './row-shape';
import { wrapImport, wrapList } from './wrap';

/**
 * The repo's own test, emitted beside it: a generated file with no test is uncovered source in an
 * app whose gate holds a coverage floor. Runs against the in-memory driver — the same contract
 * Postgres serves — so it needs no database.
 */
export const repoTest = (
  name: NameSet,
  dbModule: string,
  stems: EntityStems,
  shape: RowShape,
): string => `// The ${name.kebab} repo against the in-memory driver: the contract Postgres serves, with no
// database. What it pins is what the repo cannot show by being read — whose rows a call reaches.
${sortedImports([
  "import { ctxOf, frozenClock, runWithContext } from '@ultimat3/core';",
  "import { testActor } from '@ultimat3/policy';",
  "import { afterEach, expect, unitTest } from '@ultimat3/testing';",
  `import { driver } from '${dbModule}';`,
])}${rowTypeImport(shape, name, `./${stems.entity}`)}
import * as repo from './${stems.repo}';

const orgId = '00000000-0000-4000-8000-000000000002';
const otherOrg = '00000000-0000-4000-8000-000000000009';

// The request clock, so \`createdAt\` is an instant this file chose and "newest" is decidable.
const clock = frozenClock('2026-01-01T00:00:00.000Z');

/** What a request is to the handle: an actor, whose org every read and write runs under. */
const inOrg = <T>(org: string, run: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: testActor('member', { orgId: org }).actor, clock }), run);

const draft = (title: string) => (${draftOf(shape, name, 'orgId', 'title')});

// One store per process: without this, one test's rows are the next test's fixtures.
afterEach(() => {
  driver.reset?.();
});

unitTest('insert stores the row and byId reads it back', async () => {
  const stored = await inOrg(orgId, () => repo.insert(draft('first')));
  // Neither was supplied: the entity's own defaults filled both.
  expect(stored.id).toHaveLength(36);
  expect(stored.createdAt).toEqual(clock.now());
  expect(stored).toMatchObject(draft('first'));
  // \`toEqualRow\`, never \`toEqual\`: a \`.sealed()\` column is a non-enumerable property of a row,
  // so \`toEqual\` would call two rows equal that hold different secrets.
  expect(await inOrg(orgId, () => repo.byId(stored.id))).toEqualRow(stored);
});

unitTest('byId answers undefined for an id nothing holds', async () => {
  const absent = '00000000-0000-4000-8000-0000000000ff';
  expect(await inOrg(orgId, () => repo.byId(absent))).toBeUndefined();
});

unitTest('list is newest first and bounded', async () => {
  for (const title of ['first', 'second', 'third']) {
    await inOrg(orgId, () => repo.insert(draft(title)));
    clock.advance(1000);
  }
  const page = await inOrg(orgId, () => repo.list(2));
  expect(page.map((row) => row.${labelOf(shape)})).toEqual(['third', 'second']);
});

unitTest('list sorts before it bounds, either way', async () => {
  // Written newest-last, so a bound taken before the sort would hold the wrong two.
  for (const title of ['b', 'c', 'a']) {
    await inOrg(orgId, () => repo.insert(draft(title)));
    clock.advance(1000);
  }
  const first = await inOrg(orgId, () => repo.list(2, '${labelOf(shape)}', 'asc'));
  expect(first.map((row) => row.${labelOf(shape)})).toEqual(['a', 'b']);
  const last = await inOrg(orgId, () => repo.list(2, '${labelOf(shape)}', 'desc'));
  expect(last.map((row) => row.${labelOf(shape)})).toEqual(['c', 'b']);
});

unitTest('an actor in another org never reads the row, and no call names an org', async () => {
  const stored = await inOrg(orgId, () => repo.insert(draft('private')));
  // Neither read takes an org: the handle scopes both to the actor it runs under.
  expect(await inOrg(otherOrg, () => repo.byId(stored.id))).toBeUndefined();
  expect(await inOrg(otherOrg, () => repo.list())).toEqual([]);
  expect(await inOrg(orgId, () => repo.list())).toHaveLength(1);
});

unitTest('a read with no actor is refused rather than answered for every org', async () => {
  const refused = await repo.list().catch((error: unknown) => error);
  expect(refused).toBeUltimateError('X_TENANCY_UNSCOPED');
});
${shape.archivable ? ARCHIVE_TESTS : ''}`;

const ARCHIVE_TESTS = `
unitTest('archive takes the row off the list, once, and keeps it', async () => {
  const stored = await inOrg(orgId, () => repo.insert(draft('done')));
  const at = clock.now();
  const archived = await inOrg(orgId, () => repo.archive(stored.id, at));
  expect(archived?.archivedAt).toEqual(at);
  expect(await inOrg(orgId, () => repo.list())).toEqual([]);
  // A second archive changes nothing: the first instant stands.
  clock.advance(1000);
  const again = await inOrg(orgId, () => repo.archive(stored.id, clock.now()));
  expect(again?.archivedAt).toEqual(at);
  expect((await inOrg(orgId, () => repo.byId(stored.id)))?.archivedAt).toEqual(at);
});

unitTest('an actor in another org archives nothing of this one', async () => {
  const stored = await inOrg(orgId, () => repo.insert(draft('ours')));
  expect(await inOrg(otherOrg, () => repo.archive(stored.id, clock.now()))).toBeUndefined();
  expect(await inOrg(orgId, () => repo.list())).toHaveLength(1);
});
`;

/** The row literal's lines: every column, one per line, a money column with why it is an object. */
const rowLines = (shape: RowShape, name: NameSet): string => {
  const properties = rowProperties(
    shape,
    name,
    `'valid ${labelOf(shape)}'`,
    "{ minor: 1000, currency: 'USD' }",
  );
  return properties
    .map((line, index) => {
      const column = shape.columns[index];
      if (column?.type !== 'money' || column.nullable) return `  ${line},`;
      return `  // \`money()\` puts \`MoneyValue\` on the row — the same type \`@ultimat3/money\`'s \`Money\` is,
  // so this value goes straight to \`add()\`, \`formatMoney()\` and \`<Money>\` with no conversion.
  // Integer minor units, never a float; the column is a Postgres bigint and a stored value past
  // ±2^53 is refused when it is read rather than rounded into the row.
  ${line},`;
    })
    .join('\n');
};

/** The first money column a rule judges, by name: what the money assertions are written about. */
const requiredMoney = (shape: RowShape): string | undefined =>
  shape.columns.find((column) => column.type === 'money' && !column.nullable)?.name;

/** What the description says of a money column; nothing in an entity that has none. */
const moneyDescription = (snake: string, shape: RowShape): string => {
  const money = requiredMoney(shape);
  if (money === undefined) return '';
  const physical = names(money).snake;
  return `
  // One \`${money}\` property, three physical columns: integer minor units, the ISO code, and the
  // nullable scale. The description is where that shows, and it is what fails here if money ever
  // becomes a float — or if a migration forgets the scale column and unscales every sub-cent row.
  expect(described.columns.map((column) => column.column)).toContain('${physical}_minor');
  expect(described.columns.map((column) => column.column)).toContain('${physical}_currency');
  expect(described.columns.map((column) => column.column)).toContain('${physical}_scale');
  // Named first: the assertion line carries the entity's own name and stays under the app's
  // formatter width whatever that name is.
  const rules = described.invariants.map((rule) => rule.name);
  expect(rules).toContain('${snake}_${physical}_non_negative');`;
};

export const entityTest = (
  name: NameSet,
  snake: string,
  table: string,
  stems: EntityStems,
  shape: RowShape,
): string => `// The ${name.kebab} entity's declaration: the table it maps to and the invariants it names. Both
// are what the migration generator and every query read, so both are worth pinning.
import { expect, unitTest } from '@ultimat3/testing';
import type { ${name.pascal} } from './${stems.entity}';
${wrapImport([`${name.pascal}View`, name.camel], `./${stems.entity}`)}

type Over = Partial<${name.pascal}>;

const row = (over: Over = {}): ${name.pascal} => ({
  id: '00000000-0000-4000-8000-000000000001',
  orgId: '00000000-0000-4000-8000-000000000002',
${rowLines(shape, name)}
  ...over,
});

unitTest('${name.camel} declares a table with invariants', () => {
  expect(${name.camel}.$name).toBe('${table}');
  expect(${name.camel}.$tenantColumn).toBe('orgId');
  const named = ${name.camel}.$invariants.map((rule) => rule.name);
  expect(named).toContain('${snake}_${names(labelOf(shape)).snake}_not_blank');
});

unitTest('${name.camel} describes itself for the manifest', () => {
  // \`$describe()\` is what x manifest, /_x and the MCP dev tools all read — one projection, so
  // a column added below reaches every one of them without a second declaration.
  const described = ${name.camel}.$describe();
  expect(described.orgScoped).toBe(true);${moneyDescription(snake, shape)}
});

unitTest('${name.pascal}View projects the row an action returns', () => {
  const keys = ${name.pascal}View.$keys;
${wrapList('  ', 'expect(keys).toEqual([', viewKeys(shape), ']);')}
  // The org id is the caller's context, never the client's data: a view that leaked it would
  // let a response carry a tenant boundary the policy already decided.
  expect(keys).not.toContain('orgId');
});

${invariantTest(name, shape)}

unitTest('${name.camel} parses a row through its own columns', () => {
  // \`$parse\` is the entity's own coercion, so a row read back from SQL and a row built in a
  // test go through the same code — a drifting column type fails here first.
  const parsed = ${name.camel}.$parse(row());
  expect(parsed.${labelOf(shape)}).toBe('valid ${labelOf(shape)}');${requiredMoney(shape) === undefined ? '' : `\n  expect(parsed.${requiredMoney(shape)}.currency).toBe('USD');`}
});
`;

/** What the entity's own rules refuse: a blank label always, a negative amount where it has one. */
const invariantTest = (name: NameSet, shape: RowShape): string => {
  const label = labelOf(shape);
  const money = requiredMoney(shape);
  const lines = [
    `  const blank = row({ ${label}: '   ' });`,
    ...(money === undefined
      ? []
      : [`  const negative = row({ ${money}: { minor: -1, currency: 'USD' } });`]),
    `  expect(() => ${name.camel}.$assert(row())).not.toThrow();`,
    `  expect(() => ${name.camel}.$assert(blank)).toThrow();`,
    ...(money === undefined ? [] : [`  expect(() => ${name.camel}.$assert(negative)).toThrow();`]),
  ];
  const what = money === undefined ? 'a blank' : 'blank and negative';
  return `unitTest('${name.camel} invariants reject ${what}', () => {\n${lines.join('\n')}\n});`;
};
