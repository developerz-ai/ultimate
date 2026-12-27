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

/** A clause that is no answer: where it stands, the verb that holds there, and its words. */
interface Unread {
  readonly at: number;
  readonly verb: string;
  readonly text: string;
}

interface Answer {
  readonly renames: readonly { readonly from: string; readonly to: string }[];
  readonly drops: ReadonlySet<string>;
  readonly unread: readonly Unread[];
}

/** A column that leaves, and what becomes of it: its new name, or `null` for a drop. */
export interface Fate {
  readonly entity: EntityDescriptionLike;
  readonly from: string;
  readonly to: string | null;
}

/**
 * `rename a to b, c to d, drop e`: a verb holds until the next one. Anything else, an item with one
 * word more included, answers nothing: a name is prose until a clause is exactly this, and once one
 * is, every clause has to be (`halfRead`). An old column is named alone, or as `posts.title` where
 * two tables lose one of that name. What is whole under the verb that holds is that verb's: a column
 * may be called `drop`.
 */
export function answerIn(name: string): Answer {
  const renames: { from: string; to: string }[] = [];
  const drops = new Set<string>();
  const unread: Unread[] = [];
  let verb = '';
  for (const [at, item] of name.split(',').entries()) {
    const words = item.split(/\s+/).filter((word) => word !== '');
    const whole = (): boolean =>
      verb === 'rename'
        ? words.length === 3 && words[1]?.toLowerCase() === 'to'
        : verb === 'drop' && words.length === 1;
    const first = words[0]?.toLowerCase();
    if ((first === 'rename' || first === 'drop') && !whole()) {
      verb = first;
      words.shift();
    }
    if (!whole()) {
      unread.push({ at, verb, text: item.trim() });
      continue;
    }
    const [from = '', , to = ''] = words;
    if (verb === 'rename') renames.push({ from, to });
    else drops.add(from);
  }
  return { renames, drops, unread };
}

/** What is said of each, as the name that `answerIn` reads back. */
export const nameSaying = (renames: readonly string[], drops: readonly string[]): string =>
  [
    ...(renames.length === 0 ? [] : [`rename ${renames.join(', ')}`]),
    ...(drops.length === 0 ? [] : [`drop ${drops.join(', ')}`]),
  ].join(', ');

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

/** Kept one release more by `retired`, or dropped after it was: nobody asks what became of it. */
const isRetired = (entity: EntityDescriptionLike, column: ColumnDescription): boolean =>
  column.retired === true || entity.retired?.includes(column.name) === true;

/** A column that leaves its table. A `retired` one is asked about by nobody, and may be renamed. */
interface Leaving {
  readonly entity: EntityDescriptionLike;
  readonly from: string;
  readonly retired: boolean;
}

const leavingColumns = (
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
): readonly Leaving[] =>
  entities.flatMap((entity) => {
    const declared = new Set(entity.columns.map((column) => column.column));
    return (findTable(current, entity.table)?.columns ?? [])
      .filter((column) => !declared.has(column.name))
      .map((column) => ({ entity, from: column.name, retired: isRetired(entity, column) }));
  });

/** Whether an answer's `asked` is this table's column. */
const isNamed = (asked: string, table: string, column: string): boolean =>
  asked === column || asked === `${table}.${column}`;

/**
 * The migration's name that answers for every column at once: one left out would be asked about
 * again. Each name has been through `shown`, or is a placeholder. A column two tables lose under
 * one name, and not to one fate, takes its table's.
 */
function answerName(fates: readonly Fate[]): string {
  const old = ({ entity, from, to }: Fate): string =>
    fates.some(
      (other) => other.from === from && other.entity.table !== entity.table && other.to !== to,
    )
      ? `${shown(entity.table)}.${from}`
      : from;
  const renames = fates.filter(({ to }) => to !== null);
  const drops = fates.filter(({ to }) => to === null);
  return nameSaying(
    [...new Set(renames.map((each) => `${old(each)} to ${each.to}`))],
    [...new Set(drops.map(old))],
  );
}

const shownFates = <T extends Fate>(fates: readonly T[]): readonly T[] =>
  fates.map((each) => ({
    ...each,
    from: shown(each.from),
    to: each.to === null ? null : shown(each.to),
  }));

const ROLLS =
  'then x db gen: no data moves, and the pods of both releases read it — or rename it in the ' +
  'database too, if the app was never deployed or one instance stops before the next starts';

/** The name answers and the flag does not: the statement is right, the moment may not be. */
const renameNotRolling = (pairs: readonly RenamedColumn[], drops: readonly Fate[]): DbError => {
  const [first] = pairs;
  const more = pairs.length > 1 ? ` (and ${pairs.length - 1} more)` : '';
  return new DbError({
    code: 'X_MIGRATION_ROLLING_UNSAFE',
    cause:
      `renaming "${first?.entity.table}"."${first?.from}" to ${quoted(first?.to ?? '')}${more} in the database ` +
      'fails every read and insert of the pods still running the previous release, which name the old column (X_DB_SCHEMA_STALE)',
    fix: `${keepColumns(pairs)}, ${ROLLS}: x db gen ${migrationNameArg(answerName(shownFates([...pairs, ...drops])))} --rolling-unsafe`,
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
  drops: readonly Fate[],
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
  const said = shownFates(answered);
  const gone = shownFates(drops);
  const all = [...said, ...pairs];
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
  const dropped = answerName([...said, ...gone, ...pairs.map((pair) => ({ ...pair, to: null }))]);
  const line = `${keep}, ${ROLLS}: x db gen ${migrationNameArg(answerName([...all, ...gone]))} --rolling-unsafe`;
  // A rename already answered is one in the database, which is what the flag is for.
  const fix =
    said.length === 0
      ? `${line} — not renamed: x db gen ${migrationNameArg(dropped)}`
      : `${line} — not renamed: x db gen ${migrationNameArg(dropped)} --rolling-unsafe`;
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
  said: readonly Fate[],
): DbError | undefined {
  const asked = `the name asks to rename "${entity.table}"."${held.name}" to ${quoted(to)}, and `;
  const table = entityCall(entity.name);
  const [old, wanted] = [shown(held.name), shown(to)];
  const others = shownFates(
    said.filter((each) => each.entity !== entity || each.from !== held.name),
  );
  const answer = (next: string | null): string =>
    answerName([...others, { entity, from: old, to: next }]);
  const name = migrationNameArg(answer(wanted));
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
      `x db gen ${migrationNameArg(answer('<column>'))} --rolling-unsafe   # <column>: one that ${table} declares and the table does not have yet — not renamed: x db gen ${migrationNameArg(answer(null))}`,
    );
  }
  const type = sqlType(next.kind);
  if (type === held.dataType) return undefined;
  return migrationIrreversible(
    `${asked}one is ${held.dataType} and the other ${type}: a rename changes no type`,
    `${wanted}: <a ${held.dataType} column>   # on ${table}, then x db gen ${name} --rolling-unsafe, and its new type in the x db gen after that one`,
  );
}

/** One column asked to become two: the values go to one of them, and nobody but the author knows which. */
function twoNames(
  { entity, from, to }: RenamedColumn,
  other: string,
  said: readonly Fate[],
): DbError {
  const others = shownFates(said.filter((each) => each.entity !== entity || each.from !== from));
  const name = (next: string): string =>
    answerName([...others, { entity, from: shown(from), to: shown(next) }]);
  return migrationIrreversible(
    `the name asks to rename "${entity.table}"."${from}" to ${quoted(to)} and to ${quoted(other)}, and one column has the values`,
    `x db gen ${migrationNameArg(name(to))} --rolling-unsafe — or, for the other: x db gen ${migrationNameArg(name(other))} --rolling-unsafe`,
  );
}

/** One column asked to be renamed and dropped: a loss that the same name says is none. */
function renamedAndDropped(
  { entity, from, to }: Fate,
  said: readonly Fate[],
  rollingUnsafe: boolean,
): DbError {
  const others = shownFates(said.filter((each) => each.entity !== entity || each.from !== from));
  const name = (next: string | null): string =>
    answerName([...others, { entity, from: shown(from), to: next }]);
  const line = `x db gen ${migrationNameArg(name(shown(to ?? '')))} --rolling-unsafe — or, to lose its values: x db gen ${migrationNameArg(name(null))}`;
  return migrationIrreversible(
    `the name asks to rename "${entity.table}"."${from}" to ${quoted(to ?? '')} and to drop it`,
    rollingUnsafe ? `${line} --rolling-unsafe` : line,
  );
}

/**
 * A rename asked for by a name no column that leaves has: a slip, and the column it meant would be
 * dropped, or stay beside a new, empty one. `lost` are the ones nobody answered for.
 */
function renameOfNothing(asked: string, lost: readonly Fate[], rest: readonly Fate[]): DbError {
  const others = shownFates(rest);
  const open = shownFates(lost);
  const name = (to: string | null): string =>
    answerName([...others, ...open.map((each) => ({ ...each, to }))]);
  const cause = `the name asks to rename ${quoted(asked)}, and no table loses a column of that name`;
  if (lost.length === 0) {
    return migrationIrreversible(
      cause,
      'x db gen "<name>"   # <name>: one that says no rename, or `rename <the old column> to <the new one>` where the entity declares the new one in place of the old',
    );
  }
  return migrationIrreversible(
    `${cause}: ${lost.map(({ entity, from }) => `"${entity.table}"."${from}"`).join(', ')} left, and would be dropped with every value`,
    `x db gen ${migrationNameArg(name('<column>'))} --rolling-unsafe   # <column>: the new name of each — not renamed: x db gen ${migrationNameArg(name(null))}`,
  );
}

/**
 * A name that says what becomes of something, and a clause of it that nobody can read: what it was
 * about would be dropped, or stand empty beside its new name, without a word. The line it prints
 * never holds `--allow-destructive`: that was given to another name.
 */
function halfRead(name: string, unread: readonly Unread[], rollingUnsafe: boolean): DbError {
  const asked = new Map(unread.map(({ at, verb }) => [at, verb]));
  const whole = name.split(',').map((item, at) => {
    const verb = asked.get(at);
    if (verb === undefined) return item.trim();
    return verb === 'drop' ? 'drop <column>' : 'rename <old column> to <new column>';
  });
  const [first] = unread;
  const what = first?.text ? `the clause ${quoted(first.text)}` : 'an empty clause';
  const more = unread.length > 1 ? ` (and ${unread.length - 1} more)` : '';
  const line = `x db gen ${migrationNameArg(whole.join(', '))}`;
  return migrationIrreversible(
    `the name of this migration says what becomes of a column or a table, and ${what}${more} in it is neither "rename a to b" nor "drop a": what it is about would be lost without a word`,
    `${rollingUnsafe ? `${line} --rolling-unsafe` : line}   # each clause whole; one that renames and drops nothing is left out of the name`,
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
 * that says drop is an answer, but `x verify` prints that name for every column that left. What the
 * name answered for the other columns stays in it.
 */
export function renameInstead(
  entity: EntityDescriptionLike,
  live: TableDescription,
  column: ColumnDescription,
  { fates = [], rollingUnsafe }: DropConsent,
): string {
  const recorded = new Set(live.columns.map((each) => each.name));
  const [only, ...others] = couldBecome(
    column,
    entity.columns.filter((next) => !recorded.has(next.column)),
  );
  if (only === undefined) return '';
  const rest = fates.filter(
    (each) => each.entity.table !== entity.table || each.from !== column.name,
  );
  const to = others.length === 0 ? shown(only) : '<column>';
  const name = answerName([...shownFates(rest), { entity, from: shown(column.name), to }]);
  const when =
    rollingUnsafe === true
      ? 'if it was renamed: every value stays'
      : `if it was renamed, and one instance stops before the next starts: every value stays; for a rolling deploy .column('${shown(column.name)}') on the new property, and no migration`;
  return `x db gen ${migrationNameArg(name)} --rolling-unsafe   # ${when} — dropped: `;
}

/**
 * The columns this migration renames, in every table where the name's old column left and its new
 * one arrived, and the ones its name drops. Throws while a column that left could be one that
 * arrived and nobody has said.
 */
export function renamedColumns(
  entities: readonly EntityDescriptionLike[],
  current: SchemaDescription,
  consent: DropConsent,
): { readonly renamed: readonly RenamedColumn[]; readonly dropped: readonly Fate[] } {
  const { renames, drops, unread } = answerIn(consent.name);
  const rollingUnsafe = consent.rollingUnsafe === true;
  if (unread.length > 0 && renames.length + drops.size > 0) {
    throw halfRead(consent.name, unread, rollingUnsafe);
  }
  const answered: RenamedColumn[] = [];
  const dropped: Fate[] = [];
  const lost: Fate[] = [];
  const open: OpenQuestion[] = [];
  const met = new Set<string>();
  const left = leavingColumns(entities, current);
  // A retired column is meant only where no other table loses one of that name.
  const means = (asked: string, { entity, from, retired }: Leaving): boolean =>
    isNamed(asked, entity.table, from) &&
    !(
      retired && left.some((each) => !each.retired && isNamed(asked, each.entity.table, each.from))
    );
  // All that the name answers, ahead of the first refusal: a line that left one out would be asked it.
  const said = left.flatMap((each): Fate[] => {
    const { entity, from, retired } = each;
    const to = renames.find((rename) => means(rename.from, each))?.to;
    const drop = !retired && [...drops].some((asked) => means(asked, each));
    return to === undefined && !drop ? [] : [{ entity, from, to: to ?? null }];
  });
  for (const asked of drops) {
    const meant = said.filter((each) => isNamed(asked, each.entity.table, each.from));
    // Where a table is left that only the drop speaks of, it is that one's.
    const [first] = meant.every(({ to }) => to !== null) ? meant : [];
    if (first !== undefined) throw renamedAndDropped(first, said, rollingUnsafe);
  }
  for (const entity of entities) {
    const live = findTable(current, entity.table);
    if (live === undefined) continue;
    const declared = new Set(entity.columns.map((column) => column.column));
    const recorded = new Set(live.columns.map((column) => column.name));
    const leaving = new Map(
      live.columns.filter(({ name }) => !declared.has(name)).map((column) => [column.name, column]),
    );
    let arriving = entity.columns.filter((column) => !recorded.has(column.column));
    for (const { from: asked, to } of renames) {
      const held = [...leaving.values()].find((column) =>
        means(asked, { entity, from: column.name, retired: isRetired(entity, column) }),
      );
      if (held === undefined) {
        const before = answered.find(
          (each) => each.entity === entity && isNamed(asked, entity.table, each.from),
        );
        if (before === undefined) continue;
        if (before.to !== to) throw twoNames(before, to, said);
      }
      met.add(asked);
      if (held === undefined) continue;
      const refused = obstacle(entity, held, to, arriving, said);
      if (refused !== undefined) throw refused;
      leaving.delete(held.name);
      arriving = arriving.filter((column) => column.column !== to);
      answered.push({ entity, from: held.name, to });
    }
    for (const column of leaving.values()) {
      if (entity.retired?.includes(column.name) === true) continue;
      const fate: Fate = { entity, from: column.name, to: null };
      if ([...drops].some((asked) => isNamed(asked, entity.table, column.name))) {
        dropped.push(fate);
        continue;
      }
      // One retired before goes now, and nobody asks what became of it.
      const candidates = column.retired === true ? [] : couldBecome(column, arriving);
      if (candidates.length > 0) open.push({ entity, column, candidates });
      else lost.push(fate);
    }
  }
  if (open.length > 0) throw renamedOrDropped(open, answered, dropped, rollingUnsafe);
  // Prose, but it asks for a rename: what leaves may be what it means.
  const begun = unread.filter(({ verb }) => verb === 'rename');
  if (begun.length > 0 && lost.length > 0) throw halfRead(consent.name, begun, rollingUnsafe);
  // Of a column that stays it is only a name, as long as nothing else is lost beside it. One of a
  // table that leaves is no column's at all: `tableDropRefusal` answers it, under every flag.
  const isThere = (asked: string): boolean =>
    current.tables.some(
      ({ name, columns }) =>
        name === asked || columns.some((column) => isNamed(asked, name, column.name)),
    );
  const tables = new Set(entities.map(({ table }) => table));
  const slip = renames.find(
    ({ from }) =>
      !met.has(from) &&
      (tables.has(from) || findTable(current, from) === undefined) &&
      (lost.length > 0 || !isThere(from)),
  );
  if (slip !== undefined) throw renameOfNothing(slip.from, lost, [...answered, ...dropped]);
  if (answered.length > 0 && !rollingUnsafe) throw renameNotRolling(answered, dropped);
  return { renamed: answered, dropped };
}
