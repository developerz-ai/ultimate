// `x g query <name> --feature <slice> [--live]` — a read. Live queries must be deterministic and bounded, so the
// generated declaration always carries `orderBy` + `limit` and the generated test pins them:
// an unbounded live query is a memory leak that only shows up under load.

import { stripComments } from '@ultimat3/core';
import type { FeatureTarget } from './entity';
import type { GeneratedFile, NameSet } from './naming';
import { names } from './naming';
import {
  assertSliceExports,
  QuerySliceEntityError,
  readsThroughView,
  withoutOwnedTests,
} from './query-slice';
import type { ReadShape } from './query-tests';
import { defaultSort, liveReadTest, queryTest, readCases } from './query-tests';
import { rowLabelOf, rowSortsOf } from './row-shape';
import { PLACEHOLDER_DB_MODULE } from './scaffold-db-client';
import { foreignSliceEntity, sliceFoundation, sliceRowShape } from './slice-foundation';
import { wrapImport } from './wrap';

/** A live read always fans out fresh, so a TTL on it would only ever be dead configuration. */
const cacheLine = (feature: NameSet, live: boolean): string =>
  live ? '' : `\n  cache: { tags: [${feature.camel}Tag], ttlMs: 30_000 },`;

/**
 * The projection a read answers through: the slice's `<Feature>View`, the shape its actions
 * already answer — so a column added to the entity reaches the wire only by an edit to the view,
 * and the tenant column never does. Live too: `@ultimat3/realtime` narrows every patch to the
 * columns the snapshot's rows carry (`narrowRow`).
 */
const viewProjection = (feature: NameSet): string => `
/**
 * What this read answers: the slice's \`${feature.pascal}View\`, the shape its actions answer —
 * never the whole row. A column added to the entity reaches the wire only once the view lists it,
 * and the tenant column never does.
 */
const viewOf = (row: ${feature.pascal}): ${feature.pascal}View => {
  const keys = ${feature.pascal}View.$keys;
  return Object.fromEntries(keys.map((key) => [key, row[key]])) as ${feature.pascal}View;
};
`;

/** The filter an archivable slice's read carries, on the chain as in the repo. */
const ON_THE_LIST = `
      // The rows nobody archived, as \`repo.list\` reads them.
      .where({ archivedAt: null })`;

/** The `sql:` thunk: the repo's page, through the view when the slice declares one. */
const readThunk = (feature: NameSet, view: boolean): string =>
  view
    ? `from<${feature.pascal}View>('${feature.table}', async () => {
      const rows = await repo.list(limit, sort, dir);
      return rows.map(viewOf);
    })`
    : `from<${feature.pascal}>('${feature.table}', () => repo.list(limit, sort, dir))`;

const querySource = (
  name: NameSet,
  feature: NameSet,
  live: boolean,
  shape: ReadShape,
): string => `// ${name.camel}: a ${live ? 'live (subscribable)' : 'one-shot'} read over ${feature.pluralKebab}.
// Bounded and ordered — required for${live ? ' live queries' : ' predictable pagination'}.
// \`t\` comes from @ultimat3/query, not @ultimat3/schema: a query file imports one package.

import { from, query, t } from '@ultimat3/query';
${shape.view ? wrapImport([`type ${feature.pascal}`, `${feature.pascal}View`], '../entity') : `import type { ${feature.pascal} } from '../entity';`}
${wrapImport(
  live ? [`can${feature.pascal}Read`] : [`can${feature.pascal}Read`, `${feature.camel}Tag`],
  '../policy',
)}
import * as repo from '../repo';
${shape.view ? viewProjection(feature) : ''}
/** The columns this read sorts by: \`repo.ListSort\`, and what a page's \`listUrl\` offers. */
${shape.why === undefined ? '' : `// Only what is known: ${shape.why}.\n`}export const ${name.camel}Sorts = [${shape.sorts.map((sort) => `'${sort}'`).join(', ')}] as const;

// No \`orgId\` in the input, and none in the policy: \`repo.list\` reads through the typed handle,
// which scopes every read to the ACTOR's org, and a live window is keyed by the subscriber's
// tenant. One source of tenancy — a parameter would be a second one a caller could set.
export const ${name.camel} = query({
  input: t.object({
    limit: t.number.int().min(1).max(500).default(50),
    // Bounded above, so no request reads the whole table — at the scaffold dashboard's ROW_LIMIT,
    // its one caller past the default; a closed set, so a sort is a column this read has an order
    // for, never a caller's string.
    sort: t.enum(${name.camel}Sorts).default('${defaultSort(shape)}'),
    dir: t.enum(['asc', 'desc']).default('desc'),
  }),
  policy: can${feature.pascal}Read,
  live: ${String(live)},${cacheLine(feature, live)}
  // The refusals a caller may branch on, closed: add each code this read comes to throw.
  errors: [],
  // No \`mcp\`, as an action writes none: a tool's description is what an agent reads to decide to
  // call it, and a placeholder there is worse than no tool. A read hands rows to an agent, so
  // silence exposes nothing. Write one, then \`mcp: { expose: true, description: '…' }\`.
  sql: ({ limit, sort, dir }) =>
    // \`feature.table\`, not the kebab plural: \`from()\` quotes the identifier into the SQL text,
    // and the entity created the table as snake_case.
    ${readThunk(feature, shape.view)}${shape.archivable ? ON_THE_LIST : ''}
      // \`repo.list\`'s own order. These lines are ONE read spelled twice: the thunk is what the
      // in-memory driver answers and this chain is the SQL Postgres runs, so a sort or a direction
      // that differs here is a bounded page holding different rows on each.
      .orderBy(sort, dir)
      // The primary key last, in the same direction the handle adds it, is what makes the order
      // TOTAL: a sort column alone ties, and two rows that tie can swap between evaluations — a
      // bounded read then drops one and repeats the other, and a live subscription patches a row
      // it never sent.
      .orderBy('id', dir)
      .limit(limit),
});
`;

export interface QueryOptions extends FeatureTarget {
  readonly live?: boolean;
  /** Every locale the planted entity's admin labels ship for. Defaults to `['en']`. */
  readonly locales?: readonly string[];
  /**
   * The slice's `entity.ts`, or absent when the feature has none yet. Decides one thing: whether
   * the unit test may STORE rows (`sliceRowShape`). `x g resource` passes the entity it is
   * writing in the same run; `x g query` reads the one on disk.
   */
  readonly sliceEntity?: string;
  /** The slice's `repo.ts` as it stands on disk, or absent alongside `sliceEntity`. */
  readonly sliceRepo?: string;
  /**
   * The slice's `policy.ts` as it stands on disk, absent when the slice has none yet (and then the
   * scaffolded one is written). The read IMPORTS `can<Feature>Read` from it — `action.ts`'s reason.
   */
  readonly slicePolicy?: string;
}

/** The repo's own `list`, up to the next export; the whole module when it declares none. */
const listIn = (repo: string): string =>
  /\bexport\s+(?:(?:async\s+)?function|const)\s+list\b[\s\S]*?(?=\nexport\b|$)/.exec(repo)?.[0] ??
  repo;

/**
 * Whether `repo.list` answers only the rows nobody archived. Read off the repo when one is on disk:
 * the SQL and the in-memory half are one read, so a filter only one of them has is two answers. Off
 * `list` alone: an `archive()` beside it writes the same column.
 */
const readsUnarchived = (target: QueryOptions): boolean =>
  /\barchivedAt\s*:/.test(stripComments(target.sliceEntity ?? '')) &&
  (target.sliceRepo === undefined ||
    /\barchivedAt\b/.test(listIn(stripComments(target.sliceRepo))));

export function queryFiles(rawName: string, target: QueryOptions): readonly GeneratedFile[] {
  const name = names(rawName);
  const feature = names(target.feature);
  const live = target.live === true;
  const dir = `${target.surfaceDir}/${target.feature}/${live ? 'live' : 'queries'}`;
  const foreign = foreignSliceEntity(target.feature, target.sliceEntity);
  if (foreign !== undefined) {
    throw new QuerySliceEntityError({ path: `${dir}/${name.kebab}.ts`, ...foreign });
  }
  assertSliceExports(target, feature, live);
  const label = rowLabelOf(target.sliceEntity, target.sliceRepo, feature.table);
  const sorts = rowSortsOf(target.sliceEntity, target.sliceRepo, feature.table);
  const archivable = readsUnarchived(target);
  const filtered = archivable ? ['archivedAt'] : [];
  const shape: ReadShape = {
    live,
    row: sliceRowShape(target, target.sliceEntity, target.sliceRepo),
    label: label.column,
    why: label.why,
    sorts,
    archivable,
    view: readsThroughView(feature, target.sliceEntity, ['id', ...sorts, ...filtered]),
    dbModule: target.dbModule ?? PLACEHOLDER_DB_MODULE,
  };
  return [
    // A read declares the row type it returns (`../entity`), the rule that admits it (`../policy`)
    // and the one module allowed to query the table (`../repo`) — all three are the slice's, and
    // `--live` changes only which directory this file lands in.
    ...withoutOwnedTests(sliceFoundation(target, ['entity', 'policy'], target.locales), target),
    { path: `${dir}/${name.kebab}.ts`, contents: querySource(name, feature, live, shape) },
    // The suffix follows the WRAPPER, which follows `--live`: a `liveTest` in a plain
    // `<name>.test.ts` runs under `unit`, so `x test live` had no files in an app full of them.
    {
      path: `${dir}/${name.kebab}${live ? '.live' : ''}.test.ts`,
      contents: live
        ? queryTest(name, feature, shape)
        : `${queryTest(name, feature, shape)}\n${readCases(feature, shape)}`,
    },
    // A live read's unit half, in its own file: the suite above runs on the `live` step.
    ...(live
      ? [{ path: `${dir}/${name.kebab}.test.ts`, contents: liveReadTest(name, feature, shape) }]
      : []),
  ];
}
