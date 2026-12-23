// `x g entity <name>` — a table, its domain type and its invariants, plus the repo that owns the
// only DB access for the feature and reads through the app's typed handle. Emitted as strings
// rather than copied fixture files so the generator output is typed, diffable and testable from a
// unit test.

import type { EntityStems } from './entity-module';
import { entityStems } from './entity-module';
import { entityTest, repoTest } from './entity-tests';
import { sortedImports } from './imports';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import type { RowShape, ScaffoldColumn } from './row-shape';
import { labelOf, shapeOf, viewKeys } from './row-shape';
import { PLACEHOLDER_DB_MODULE } from './scaffold-db-client';
import { LINE_WIDTH, wrapImport, wrapList } from './wrap';

/** `extends Partial<RowShape>`: the columns asked for, and whether the row can be archived. */
export interface FeatureTarget extends Partial<RowShape> {
  /** `apps/web/app` or `apps/web/site` — the surface the feature lives in. */
  readonly surfaceDir: string;
  readonly feature: string;
  /**
   * The app's own db package, `@<app>/db` — where the generated `repo.ts` imports the typed handle
   * from. Supplied by `x g` (read off `packages/db/package.json`) and by `x new`; absent only in a
   * pure call that names no app, which gets `PLACEHOLDER_DB_MODULE`.
   */
  readonly dbModule?: string;
}

/** One column as the entity declares it, with the reason a money column is three. */
const columnLines = (column: ScaffoldColumn): string => {
  const builder = column.type === 'text' ? 'text({ max: 200 })' : `${column.type}()`;
  const line = `    ${column.name}: ${builder}${column.nullable ? '.nullable()' : ''},`;
  if (column.type !== 'money') return line;
  const physical = names(column.name).snake;
  return `    // One property, three physical columns: ${physical}_minor bigint + ${physical}_currency char(3) +
    // the nullable ${physical}_scale integer. Money is integer minor units plus an ISO code, never a
    // float; the scale is what lets an amount name a sub-cent value, and NULL is not 0.
${line}`;
};

/** The rule a required column earns: a text says something, an amount is not negative. */
const ruleOf = (snake: string, column: ScaffoldColumn): readonly string[] => {
  if (column.nullable) return [];
  const rule = `${snake}_${names(column.name).snake}`;
  if (column.type === 'text') {
    return [
      wrapList(
        '    ',
        'invariant(',
        [`'${rule}_not_blank'`, `c.${column.name}.trimmed().minLength(1)`],
        '),',
      ),
    ];
  }
  if (column.type !== 'money') return [];
  return [
    wrapList(
      '    ',
      'invariant(',
      [`'${rule}_non_negative'`, `c.${column.name}.minor.atLeast(0)`],
      '),',
    ),
  ];
};

const entitySource = (
  name: NameSet,
  snake: string,
  table: string,
  stems: EntityStems,
  shape: RowShape,
): string => `// The ${name.camel} table, its domain type and its invariants. No I/O beyond the column
// definitions: ${stems.repo}.ts owns every query that touches this table.

${wrapImport([...new Set(['entity', 'invariant', 'timestamp', 'uuid', ...shape.columns.map((column) => column.type)])], '@ultimat3/entity')}

export const ${name.camel} = entity('${table}', {
  // Naming the tenant column is what turns tenancy on: a read without an org predicate then
  // fails with X_TENANCY_UNSCOPED instead of leaking another org's rows.
  //
  // SINGLE-TENANT APP? There is no flag: \`x g action\`, \`x g query\` and \`x g policy\` decide on
  // \`orgId\` too, so the edit is per slice and it is this: delete \`tenant: 'orgId'\` and the
  // \`orgId: uuid()\` column below and drop \`'orgId'\` from \`indexes\`. ${stems.repo}.ts needs no edit —
  // it names no org. ${stems.entity}.test.ts then expects \`$tenantColumn\` null and \`orgScoped\` false,
  // its \`row()\` fixture and ${stems.repo}.test.ts's \`draft()\` lose \`orgId\`, and ${stems.repo}.test.ts loses its
  // last test. policy.ts's \`can${name.pascal}Write\` stops reading \`input.orgId\` (\`can('…:write')\`
  // alone is the rule), and from then on \`x g action\` and \`x g mutator\` input no \`orgId\`.
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid(),
${shape.columns.map(columnLines).join('\n')}
    // Always timestamptz. Stored UTC; formatted at the edge with an explicit IANA time zone.
    createdAt: timestamp().defaultNow(),${shape.archivable ? ARCHIVED_COLUMN : ''}
  },
  // Each rule runs in the app on write AND as a Postgres CHECK — one declaration, both sides.
  // \`c\` is typed from the columns above: a misspelled one is a compile error naming the column.
  invariants: (c) => [
${shape.columns.flatMap((column) => ruleOf(snake, column)).join('\n')}
  ],
  indexes: [{ on: ['orgId', 'createdAt'] }],
  // PARTITIONED? \`partitionBy: { column: 'createdAt', interval: 'month' }\` needs its maintenance
  // job too, or no partition is created ahead: export \`partitions()\` from '@ultimat3/jobs' in a
  // module listed under \`jobs\` in apps/web/api/index.ts, and its \`.schedule\` under \`tasks\`.
});

export type ${name.pascal} = typeof ${name.camel}.$row;

// What leaves the server: an action writes \`output: ${name.pascal}View\` and the shape is the
// columns', never a second declaration to keep in sync. The tenant column is not in it — an org
// id is the caller's context, not the client's data.
${wrapList('', `export const ${name.pascal}View = ${name.camel}.$view([`, viewKeys(shape), ']);')}
export type ${name.pascal}View = typeof ${name.pascal}View.$row;
`;

/** What archiving stamps. In the view, so the action that archives answers what it did. */
const ARCHIVED_COLUMN = `
    // Null while the row is on the list. Archiving stamps it once; nothing is deleted. The default is
    // stated for what makes rows out of this declaration (\`x exercise\`, a factory): theirs are listed.
    archivedAt: timestamp().nullable().default(null),`;

/**
 * A fluent read the way Biome prints it: on one line while it fits, one call per line when it does
 * not. The name decides which — `db.creditNoteAttachments` breaks a chain `db.posts` does not — so
 * a fixed shape is a red `lint` over code nobody typed.
 */
const chain = (indent: string, head: string, calls: readonly string[]): string => {
  const joined = `${indent}${head}${calls.join('')};`;
  if (joined.length <= LINE_WIDTH) return joined;
  return `${indent}${head}\n${calls.map((call) => `${indent}  ${call}`).join('\n')};`;
};

/** The insert shape's alias, broken inside \`Insertable<…>\` the way Biome breaks one that is long. */
const newRowType = (row: string, camel: string): string => {
  const flat = `export type New${row} = Insertable<typeof ${camel}.$columns>;`;
  return flat.length <= LINE_WIDTH
    ? flat
    : `export type New${row} = Insertable<\n  typeof ${camel}.$columns\n>;`;
};

/** The write `archive-<feature>` calls, in the one module that queries the table. */
const archiveFunction = (name: NameSet, table: string): string => `
/**
 * Takes a row off the list and answers it; \`undefined\` when the actor's org holds no such row. One
 * archived before is answered as it is, with the instant it was really archived. A write by id, so
 * a live list drops the row at once; a filtered write tells it only that something changed.
 */
${wrapList('', 'export async function archive(', ['id: string', 'at: Date'], `): Promise<${name.pascal} | undefined> {`)}
  const row = await byId(id);
  if (row === undefined || row.archivedAt !== null) return row;
  return ${table}.update(id, { archivedAt: at });
}
`;

const repoSource = (
  name: NameSet,
  dbModule: string,
  stems: EntityStems,
  shape: RowShape,
): string => {
  const label = labelOf(shape);
  const row = name.pascal;
  const table = `db.${name.plural}`;
  const listSignature = wrapList(
    '',
    'export async function list(',
    ['limit = 50', "sort: ListSort = 'createdAt'", "dir: 'asc' | 'desc' = 'desc'"],
    `): Promise<readonly ${row}[]> {`,
  );
  const byIdSignature = wrapList(
    '',
    'export async function byId(',
    ['id: string'],
    `): Promise<${row} | undefined> {`,
  );
  const byIdBody = `  return (await ${table}.where({ id }).one()) ?? undefined;`;
  const insertSignature = wrapList(
    '',
    'export async function insert(',
    [`row: New${row}`],
    `): Promise<${row}> {`,
  );
  const listChain = chain('  ', `return ${table}`, [
    ...(shape.archivable ? ['.where({ archivedAt: null })'] : []),
    '.orderBy(sort, dir)',
    '.limit(limit)',
    '.all()',
  ]);
  return `// The only module allowed to query the ${name.pluralKebab} table. Routes call actions and
// queries; actions call services; services call this.
//
// Every statement goes through the typed handle (\`db.<table>\`), so a renamed column is a compile
// error here and there is no SQL text to keep in step with the entity. The handle owns the rest:
// tenancy (every read runs under the ACTOR's org, so no function here takes or names one), the
// codecs (money is one property; a sealed column is opened on read), keyset paging (\`.limit()\`,
// \`.after(cursor)\`) and the ambient transaction.
//
// Raw SQL has two homes and neither is this file: a \`query\`'s source and a migration. Reach for
// it here only for a statement the handle cannot express — a join, a window, a CTE.

${sortedImports(["import type { Insertable } from '@ultimat3/entity';", `import { db } from '${dbModule}';`])}
${wrapImport([row, name.camel], `./${stems.entity}`).replace(/^import \{/, 'import type {')}

/**
 * What an insert supplies: the declaration's own write shape. A column with a default or a
 * nullable one is optional here, so a counter or an optional relation added to the entity never
 * breaks a caller that omits it; a required column is still a compile error at every insert.
 */
${newRowType(row, name.camel)}

${byIdSignature}
${byIdBody}
}

/** The columns a list sorts by. Newest first (\`createdAt\`, \`desc\`) when nobody asks. */
export type ListSort = 'createdAt' | '${label}';

${listSignature}
  // The actor's org and nobody else's: the handle scopes the read, so there is no org to pass.
  // Ordered BEFORE it is bounded, so a sort by ${label} is the first page of it and never the newest rows
  // re-sorted; the handle adds the primary key last, in this direction, so the order is total.
${listChain}
}

${insertSignature}
  // \`id\` and \`createdAt\` are the declaration's defaults, filled by the handle. The row names its
  // org, and one that is not the actor's is refused (X_TENANCY_ACTOR_MISMATCH).
  return ${table}.insert(row);
}
${shape.archivable ? archiveFunction(name, table) : ''}`;
};

/**
 * `sibling` is the feature's SECOND entity onward: `entity.ts` is already another table's, so this
 * one lands beside it as `entity-<name>.ts` with its own `repo-<name>.ts` — a file per table, and
 * nothing the author wrote is edited to make room.
 */
export function entityFiles(
  rawName: string,
  target: FeatureTarget,
  options: { readonly sibling?: boolean } = {},
): readonly GeneratedFile[] {
  const name = names(rawName);
  const dir = `${target.surfaceDir}/${target.feature}`;
  const dbModule = target.dbModule ?? PLACEHOLDER_DB_MODULE;
  const stems = entityStems(name.kebab, options.sibling === true);
  const { snake, table } = name;
  const shape = shapeOf(target);
  return [
    { path: `${dir}/${stems.entity}.ts`, contents: entitySource(name, snake, table, stems, shape) },
    {
      path: `${dir}/${stems.entity}.test.ts`,
      contents: entityTest(name, snake, table, stems, shape),
    },
    { path: `${dir}/${stems.repo}.ts`, contents: repoSource(name, dbModule, stems, shape) },
    { path: `${dir}/${stems.repo}.test.ts`, contents: repoTest(name, dbModule, stems, shape) },
  ];
}
