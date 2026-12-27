// Single responsibility: the views `x db gen` writes — `entity(name, { view: { sql } })` emitted
// as `create [materialized] view`, recorded in the snapshot, and re-emitted whole when anything
// they could depend on moves. Split from `generate.ts`, which hands every table to its own arms and
// every view to this file, so no table arm (keys, row security, triggers) ever sees a view.

import type { EntityDescriptionLike } from './entity-shape';
import type { Plan } from './foreign-key-plan';
import { createIndex } from './index-ddl';
import type { SchemaDescription, ViewDescription } from './introspect';
import { declaredIndexes } from './invariant-ddl';
import { referencesColumn } from './retype-dependents';
import { alteredTable } from './rolling';
import { identifier } from './sql';
import { isWord, itemsOf, qualifiedNameAt, tokensOf } from './sql-tokens';
import { giveViewGrantsSql, keepViewGrantsSql } from './view-grants';

/** Tables first, views second — the partition every arm of `generateMigration` reads. */
export function splitViews(entities: readonly EntityDescriptionLike[]): {
  readonly tables: readonly EntityDescriptionLike[];
  readonly views: readonly EntityDescriptionLike[];
} {
  return {
    tables: entities.filter((entity) => entity.view === undefined),
    views: entities.filter((entity) => entity.view !== undefined),
  };
}

/** The author's query as one statement body: no trailing `;`, no trailing whitespace. */
const bodyOf = (sql: string): string => sql.trim().replace(/;\s*$/, '');

/**
 * What a declared view records: its statements, verbatim — the comparison `x db gen` makes next
 * time is between two of these, so a changed query, a changed index or `materialized` flipping is
 * a different list and a rebuild. Only a MATERIALIZED view carries indexes; Postgres has none for
 * a plain one (`entity()` refuses the declaration first).
 */
export function viewDescriptionOf(entity: EntityDescriptionLike): ViewDescription {
  const materialized = entity.view?.materialized === true;
  const kind = materialized ? 'materialized view' : 'view';
  const create = [
    `create ${kind} ${identifier(entity.table).text} as ${bodyOf(entity.view?.sql ?? '')};`,
    ...(materialized
      ? declaredIndexes(entity).map((index) => createIndex(entity.table, index))
      : []),
  ];
  return { name: entity.table, ...(materialized ? { materialized: true as const } : {}), create };
}

const drop = (view: ViewDescription): string =>
  `drop ${view.materialized === true ? 'materialized view' : 'view'} if exists ${identifier(view.name).text};`;

/**
 * The table a statement of this migration retypes, drops, or drops or renames a column of: a retype
 * is `0A000` under a view and a dropped column or table is `2BP01`. A renamed column breaks none,
 * and leaves a `select *` view answering the old name. `undefined`: no view compiled against the
 * table can tell. By its tokens: a default of `'type'` is no type.
 */
export function viewSourceTouched(statement: string): string | undefined {
  const tokens = tokensOf(statement);
  if (isWord(tokens[0], 'drop') && isWord(tokens[1], 'table')) {
    return qualifiedNameAt(tokens, isWord(tokens[2], 'if') ? 4 : 2)?.name;
  }
  const altered = alteredTable(tokens);
  return altered !== undefined && itemsOf(tokens.slice(altered.next)).some(movesAColumn)
    ? altered.table
    : undefined;
}

/** `alter column "c" [set data] type …`, `drop column`, `rename column`: as `generate.ts` writes them. */
function movesAColumn([verb, what, , how, data]: readonly string[]): boolean {
  if (!isWord(what, 'column')) return false;
  if (isWord(verb, 'drop') || isWord(verb, 'rename')) return true;
  return (
    isWord(verb, 'alter') && (isWord(how, 'type') || (isWord(how, 'set') && isWord(data, 'data')))
  );
}

/**
 * The views to rebuild: each one whose own statements moved, each that names a table `tableUp`
 * touches, and each that names one of those, as it was recorded or as it is declared. A view depends
 * on a relation only by naming it, so a name anywhere in its SQL counts and none is missed. The rest
 * stay as they are.
 */
function rebuilt(
  wanted: readonly ViewDescription[],
  recorded: readonly ViewDescription[],
  tableUp: readonly string[],
): ReadonlySet<string> {
  const names = (views: readonly ViewDescription[]): readonly string[] => views.map((v) => v.name);
  const all = [...recorded, ...wanted];
  const kept = names(recorded).filter((name) => names(wanted).includes(name));
  // Declared in another order: which reads which may have turned round, so none is left standing.
  if (
    kept.join('\n') !==
    names(wanted)
      .filter((name) => kept.includes(name))
      .join('\n')
  ) {
    return new Set(names(all));
  }
  const textOf = (views: readonly ViewDescription[], name: string): string =>
    JSON.stringify(views.find((view) => view.name === name) ?? null);
  const moved = names(all).filter((name) => textOf(recorded, name) !== textOf(wanted, name));
  const touched = new Set(moved);
  const sources = tableUp.flatMap((statement) => viewSourceTouched(statement) ?? []);
  for (let from = [...moved, ...sources]; from.length > 0; ) {
    const next = all.filter(
      (view) =>
        !touched.has(view.name) &&
        view.create.some((sql) => from.some((name) => referencesColumn(sql, name))),
    );
    for (const view of next) touched.add(view.name);
    from = names(next).slice();
  }
  return touched;
}

/** For the `down` of a view that goes for good: nothing it could be read from is left by then. */
const grantsLost = (view: ViewDescription): string =>
  `-- what was granted on ${identifier(view.name).text} by hand is not restored`;

/**
 * The view as it is made again: the migrator's until `giveViewGrantsSql` runs, with the rights every
 * new relation gets, and that role reads past every policy. So till then it shows nobody a row that
 * they may not read themselves, sent in one transaction or not: a materialized one is empty, and is filled
 * as its owner, its unique indexes after it; any other reads with its reader's rights.
 */
function showingNothing(view: ViewDescription, create: string): string {
  if (view.materialized === true) return create.replace(/;$/, '\nwith no data;');
  // `viewDescriptionOf` opens it so, and what follows is the author's own text.
  const opening = `create view ${identifier(view.name).text}`;
  return `${opening} with (security_invoker = true)${create.slice(opening.length)}`;
}

/** What a view rebuild contributes: drops ahead of every table statement, creates after them. */
export interface ViewPlan {
  readonly before: Plan;
  readonly after: Plan;
}

/**
 * Every view this migration can reach (`rebuilt`) is dropped, last declared first, and created again
 * in declaration order: a view reading another view is declared after it, and one left standing over
 * a rebuilt one is what `X_MIGRATION_VIEW_DEPENDS` looks like at deploy. A materialized view comes
 * back populated, so a rebuild costs one refresh, and nothing at all when nothing moved. What was
 * granted on one is read before the first drop and given again after its create, both ways, and before
 * the next one's: a materialized view over it is filled from what it holds by then.
 */
export function viewPlan(
  views: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  tableUp: readonly string[],
): ViewPlan {
  const wanted = views.map(viewDescriptionOf);
  const recorded = current.views ?? [];
  const before: Plan = { up: [], down: [] };
  const after: Plan = { up: [], down: [] };
  const touched = rebuilt(wanted, recorded, tableUp);
  const old = recorded.filter((view) => touched.has(view.name));
  const back = wanted.filter((view) => old.some((each) => each.name === view.name));
  const again = back.map((view) => view.name);
  const materialized = (kinds: readonly ViewDescription[]): readonly string[] =>
    kinds
      .filter((view) => view.materialized === true && again.includes(view.name))
      .map((view) => view.name);
  if (again.length > 0) {
    before.up.push(keepViewGrantsSql(again, materialized(back)));
  }
  const created = (view: ViewDescription, otherwise: readonly string[]): readonly string[] => {
    if (!again.includes(view.name)) return [...view.create, ...otherwise];
    const [create = '', ...indexes] = view.create;
    return [showingNothing(view, create), giveViewGrantsSql([view.name]), ...indexes];
  };
  for (const view of [...old].reverse()) before.up.push(drop(view));
  // `down` is reversed whole by the caller, so it is written backwards here: what comes out is
  // every recorded view recreated in its own order, after every table is back.
  before.down.push(...old.flatMap((view) => created(view, [grantsLost(view)])).reverse());
  for (const view of wanted.filter((each) => touched.has(each.name))) {
    after.up.push(...created(view, []));
    after.down.push(drop(view));
  }
  if (again.length > 0) after.down.push(keepViewGrantsSql(again, materialized(old)));
  return { before, after };
}
