// Single responsibility: whether a column that left and one that arrived are ONE column. The diff
// cannot know, so it asks, and the answer is the migration's own name: `x db gen "rename a to b"`.
// What the question prints keeps every value; only a migration named "drop a" is told how to drop.

import { renderFixShellArg } from '@ultimat3/core';
import type { DropConsent } from './column-drop';
import type { ColumnDescriptionLike, EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { isGenerated } from './generated-column';
import {
  type ColumnDescription,
  findTable,
  type SchemaDescription,
  type TableDescription,
} from './introspect';
import { migrationIrreversible } from './migration-errors';
import { migrationNameArg } from './primary-key';
import { sqlType } from './sql-type';

/** One recorded column and the declared one that takes its place. Physical names. */
export interface RenamedColumn {
  readonly entity: EntityDescriptionLike;
  readonly from: string;
  readonly to: string;
}

interface Answer {
  readonly renames: readonly { readonly from: string; readonly to: string }[];
  readonly drops: ReadonlySet<string>;
}

/**
 * `rename a to b, c to d, drop e`: a verb holds until the next one. Anything else, an item with one
 * word more included, answers nothing and is asked again: a name is prose until it is exactly this.
 */
export function answerIn(name: string): Answer {
  const renames: { from: string; to: string }[] = [];
  const drops = new Set<string>();
  let verb = '';
  for (const item of name.split(',')) {
    const words = item.split(/\s+/).filter((word) => word !== '');
    const first = words[0]?.toLowerCase();
    if (first === 'rename' || first === 'drop') {
      verb = first;
      words.shift();
    }
    const [from = '', to = '', next = ''] = words;
    if (verb === 'rename' && words.length === 3 && to.toLowerCase() === 'to') {
      renames.push({ from, to: next });
    }
    if (verb === 'drop' && words.length === 1) drops.add(from);
  }
  return { renames, drops };
}

const quoted = (name: string): string => `"${name}"`;
const shown = (name: string): string => renderFixShellArg(name, '<column>');
const entityCall = (name: string): string => `entity('${renderFixShellArg(name, '<entity>')}')`;

/** What `.column()` takes to keep the old column: a money property's three share one base name. */
function keptName(renamed: RenamedColumn): { readonly property: string; readonly base: string } {
  const { entity, from, to } = renamed;
  const property = entity.columns.find((column) => column.column === to)?.property ?? to;
  const parts = entity.columns.filter((column) => column.property === property);
  const base = parts.length > 1 ? from.slice(0, from.lastIndexOf('_')) : from;
  return { property, base };
}

/** The route that moves no data, one line per property. */
function keepColumns(renamed: readonly RenamedColumn[]): string {
  const lines = new Set(
    renamed.map((each) => {
      const { property, base } = keptName(each);
      return `.column('${shown(base)}')   # add it to ${shown(property)} of ${entityCall(each.entity.name)}`;
    }),
  );
  const [first = '', ...rest] = lines;
  return `${first}${rest.map((line) => `, ${line.replace('   # add it', '')}`).join('')}`;
}

/** The migration's name that answers. Each column has been through `shown`, or is a placeholder. */
const renameName = (pairs: readonly { readonly from: string; readonly to: string }[]): string =>
  `rename ${pairs.map(({ from, to }) => `${from} to ${to}`).join(', ')}`;

const shownPairs = (pairs: readonly RenamedColumn[]): readonly RenamedColumn[] =>
  pairs.map((each) => ({ ...each, from: shown(each.from), to: shown(each.to) }));

const ROLLS =
  'then x db gen: no data moves, and the pods of both releases read it — or rename it in the ' +
  'database too, if the app was never deployed or one instance stops before the next starts';

/** The name answers and the flag does not: the statement is right, the moment may not be. */
const renameNotRolling = (pairs: readonly RenamedColumn[]): DbError => {
  const [first] = pairs;
  const more = pairs.length > 1 ? ` (and ${pairs.length - 1} more)` : '';
  return new DbError({
    code: 'X_MIGRATION_ROLLING_UNSAFE',
    cause:
      `renaming "${first?.entity.table}"."${first?.from}" to ${quoted(first?.to ?? '')}${more} in the database ` +
      'fails every read and insert of the pods still running the previous release, which name the old column (X_DB_SCHEMA_STALE)',
    fix: `${keepColumns(pairs)}, ${ROLLS}: x db gen ${migrationNameArg(renameName(shownPairs(pairs)))} --rolling-unsafe`,
    meta: { table: first?.entity.table, column: first?.from },
  });
};

interface OpenQuestion {
  readonly entity: EntityDescriptionLike;
  readonly column: ColumnDescription;
  readonly candidates: readonly string[];
}

/**
 * Asked with every flag: `--allow-destructive` is consent to a loss the author knows of, and here
 * nobody has said there is one. Two columns that could each be the other are left for the author to
 * pair, since a pair the framework picked would put each one's values under the other's name.
 */
function renamedOrDropped(
  open: readonly OpenQuestion[],
  answered: readonly RenamedColumn[],
  rollingUnsafe: boolean,
): DbError {
  const pairs = open.map(({ entity, column, candidates }): RenamedColumn & { sure: boolean } => {
    const [only = ''] = candidates;
    const rivals = open.filter(
      (each) => each.entity === entity && each.candidates.includes(only),
    ).length;
    const sure = candidates.length === 1 && rivals === 1;
    const to = sure ? shown(only) : `<${candidates.map(shown).join(' or ')}>`;
    return { entity, from: shown(column.name), to, sure };
  });
  const all = [...shownPairs(answered), ...pairs];
  const keep = pairs.every((pair) => pair.sure)
    ? keepColumns(all)
    : `.column('${pairs[0]?.from}')   # add it, with the old name, to each property that is an old column renamed`;
  const [first] = open;
  const table = first?.entity.table ?? '';
  const column = first?.column.name ?? '';
  const more = open.length > 1 ? ` (and ${open.length - 1} more)` : '';
  const cause =
    `${quoted(column)} left "${table}" and ${(first?.candidates ?? []).map(quoted).join(', ')} arrived, ` +
    `of the same type (${first?.column.dataType})${more}: renamed, or one dropped and one added? ` +
    `x db gen does not guess, because a drop deletes every value of ${quoted(column)}`;
  const dropped = `drop ${pairs.map((pair) => pair.from).join(', ')}`;
  const fix = `${keep}, ${ROLLS}: x db gen ${migrationNameArg(renameName(all))} --rolling-unsafe — not renamed: x db gen ${migrationNameArg(dropped)}`;
  return rollingUnsafe
    ? migrationIrreversible(cause, fix)
    : new DbError({ code: 'X_MIGRATION_ROLLING_UNSAFE', cause, fix, meta: { table, column } });
}

/** Why a named rename cannot be one, or `undefined`. A name that says rename is never a drop. */
function obstacle(
  entity: EntityDescriptionLike,
  held: ColumnDescription,
  to: string,
  arriving: readonly ColumnDescriptionLike[],
): DbError | undefined {
  const asked = `the name asks to rename "${entity.table}"."${held.name}" to ${quoted(to)}, and `;
  const table = entityCall(entity.name);
  const [old, wanted] = [shown(held.name), shown(to)];
  const name = migrationNameArg(`rename ${old} to ${wanted}`);
  if (entity.retired?.includes(held.name) === true) {
    const left = entity.retired.filter((name) => name !== held.name);
    return migrationIrreversible(
      `${asked}entity "${entity.name}" lists ${quoted(held.name)} under retired, which keeps it beside a new, empty column`,
      `retired: [${left.map((name) => `'${shown(name)}'`).join(', ')}]   # on ${table}, then x db gen ${name} --rolling-unsafe`,
    );
  }
  const next = arriving.find((column) => column.column === to);
  if (next === undefined || isGenerated(next) !== (held.generated !== undefined)) {
    return migrationIrreversible(
      next === undefined
        ? `${asked}entity "${entity.name}" declares no new column ${quoted(to)}`
        : `${asked}only one of the two is computed by the database, so the values of ${quoted(held.name)} have no place in it`,
      `x db gen ${migrationNameArg(`rename ${old} to <column>`)} --rolling-unsafe   # <column>: one that ${table} declares and the table does not have yet — not renamed: x db gen ${migrationNameArg(`drop ${old}`)}`,
    );
  }
  const type = sqlType(next.kind);
  if (type === held.dataType) return undefined;
  return migrationIrreversible(
    `${asked}one is ${held.dataType} and the other ${type}: a rename changes no type`,
    `${wanted}: <a ${held.dataType} column>   # on ${table}, then x db gen ${name} --rolling-unsafe, and its new type in the x db gen after that one`,
  );
}

/** The new columns `column` could be under another name: the same type, stored or computed alike. */
export const couldBecome = (
  column: ColumnDescription,
  arriving: readonly ColumnDescriptionLike[],
): readonly string[] =>
  arriving
    .filter(
      (next) =>
        sqlType(next.kind) === column.dataType &&
        isGenerated(next) === (column.generated !== undefined),
    )
    .map((next) => next.column);

/**
 * The line a drop's refusal opens with while a column it could have become stands beside it. A name
 * that says drop is an answer, but `x verify` prints that name for every column that left.
 */
export function renameInstead(
  entity: EntityDescriptionLike,
  live: TableDescription,
  column: ColumnDescription,
  rollingUnsafe: boolean,
): string {
  const recorded = new Set(live.columns.map((each) => each.name));
  const [only, ...others] = couldBecome(
    column,
    entity.columns.filter((next) => !recorded.has(next.column)),
  );
  if (only === undefined) return '';
  const to = others.length === 0 ? shown(only) : '<column>';
  const name = migrationNameArg(`rename ${shown(column.name)} to ${to}`);
  return `x db gen ${name}${rollingUnsafe ? ' --rolling-unsafe' : ''}   # if it was renamed: every value stays — dropped: `;
}

/**
 * The columns this migration renames, in every table where the name's old column left and its new
 * one arrived. Throws while a column that left could be one that arrived and nobody has said.
 */
export function renamedColumns(
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  consent: DropConsent,
): readonly RenamedColumn[] {
  const { renames, drops } = answerIn(consent.name);
  const answered: RenamedColumn[] = [];
  const open: OpenQuestion[] = [];
  for (const entity of entities) {
    const live = findTable(current, entity.table);
    if (live === undefined) continue;
    const declared = new Set(entity.columns.map((column) => column.column));
    const recorded = new Set(live.columns.map((column) => column.name));
    const leaving = new Map(
      live.columns.filter(({ name }) => !declared.has(name)).map((column) => [column.name, column]),
    );
    let arriving = entity.columns.filter((column) => !recorded.has(column.column));
    for (const { from, to } of renames) {
      const held = leaving.get(from);
      if (held === undefined) continue;
      const refused = obstacle(entity, held, to, arriving);
      if (refused !== undefined) throw refused;
      leaving.delete(from);
      arriving = arriving.filter((column) => column.column !== to);
      answered.push({ entity, from, to });
    }
    for (const column of leaving.values()) {
      if (column.retired === true || entity.retired?.includes(column.name) === true) continue;
      if (drops.has(column.name)) continue;
      const candidates = couldBecome(column, arriving);
      if (candidates.length > 0) open.push({ entity, column, candidates });
    }
  }
  if (open.length > 0) throw renamedOrDropped(open, answered, consent.rollingUnsafe === true);
  if (answered.length > 0 && consent.rollingUnsafe !== true) throw renameNotRolling(answered);
  return answered;
}
