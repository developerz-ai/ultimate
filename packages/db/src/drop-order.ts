// Single responsibility: the order a set of tables can be dropped in, and the foreign keys that
// have to go first when no order exists, and the refusal that comes before any of them. `generate.ts`
// writes the statements; this file decides which of them may run when, because `drop table` is
// refused (`2BP01`) while anything still points at the table.

import { renderFixShellArg } from '@ultimat3/core';
import type { EntityDescriptionLike } from './entity-shape';
import type { DbError } from './errors';
import { dropForeignKey } from './foreign-key';
import type { TableDescription } from './introspect';
import { migrationIrreversible } from './migration-errors';
import { migrationNameArg } from './primary-key';
import { answerIn, nameSaying } from './rename-answer';

/**
 * Whether a migration named `rename posts to articles` asks to rename `table`. A slip in the new
 * name is no consent to lose the rows, and neither is a rename that is not finished: it may mean any.
 */
export function asksToRename(table: TableDescription, name: string): boolean {
  const { renames, unread } = answerIn(name);
  return (
    renames.some(({ from }) => from === table.name) || unread.some(({ verb }) => verb === 'rename')
  );
}

/** `name` with `table` dropped where it is renamed, and each other answer as it was. */
function droppingInstead(table: TableDescription, name: string): string {
  const { renames, drops } = answerIn(name);
  return nameSaying(
    renames.filter(({ from }) => from !== table.name).map(({ from, to }) => `${from} to ${to}`),
    [...new Set([...drops, table.name])],
  );
}

/**
 * A dropped table takes every row with it, so it is refused until `--allow-destructive`. One that
 * leaves while another arrives with every column it had is probably renamed: then the fix that
 * keeps the rows comes first, because the flag alone would delete them. One the migration's own name
 * calls renamed is refused under the flag too: no answer moves a table, and a drop is not what it says.
 */
export function tableDropRefusal(
  table: TableDescription,
  arrived: readonly EntityDescriptionLike[],
  name: string,
  rollingUnsafe = false,
): DbError {
  const asked = asksToRename(table, name);
  const answers = answerIn(name).renames.filter((each) => each.from === table.name);
  const named = arrived.find((entity) => answers.some((each) => each.to === entity.table));
  const dropName = asked ? droppingInstead(table, name) : name;
  // The flag already given stays in the line: without it a rename beside the drop is refused next.
  const rolling = rollingUnsafe ? ' --rolling-unsafe' : '';
  const drop = `x db gen ${migrationNameArg(dropName)} --allow-destructive${rolling}`;
  const lost = `dropping table "${table.name}" discards every row and cannot be undone`;
  const alike = arrived.find((entity) => {
    const columns = new Set(entity.columns.map((column) => column.column));
    // A retired column is in the database and in no entity: it says nothing either way.
    const live = table.columns.filter((column) => column.retired !== true);
    return live.length > 0 && live.every((column) => columns.has(column.name));
  });
  const renamed = named ?? alike;
  const kept = `table: '${renderFixShellArg(table.name, '<table>')}'`;
  if (renamed === undefined) {
    return asked
      ? migrationIrreversible(
          `${lost}, and the name of this migration asks for a rename, and says no new table that it becomes`,
          `${kept}   # in the entity that takes its place: it keeps the table and its rows under the new name in code. To delete the rows instead: ${drop}`,
        )
      : migrationIrreversible(lost, `${drop}   # or delete the entity in two releases`);
  }
  return migrationIrreversible(
    `${lost}, and "${renamed.table}" is new in the same step ${named === undefined ? 'with the same columns' : 'and the name of this migration calls it a rename'}: a rename would lose every row`,
    `${kept}   # in entity('${renderFixShellArg(renamed.name, '<entity>')}', …): it keeps the table and its rows under the new name in code. To delete the rows instead: ${drop}`,
  );
}

export interface DropOrder {
  /** The tables, referencing before referenced. */
  readonly tables: readonly TableDescription[];
  /** `drop constraint` statements that must run BEFORE the first drop — cycles only. */
  readonly constraints: readonly string[];
}

function referencesFrom(table: TableDescription, target: string): readonly string[] {
  return table.foreignKeys
    .filter((key) => key.referencedTable === target)
    .map((key) => dropForeignKey(table.name, key.name));
}

/**
 * Drop the children first: a table nothing still-to-be-dropped points at is always safe to drop,
 * and removing it makes its own parents safe in turn. Alphabetical order — which is what
 * `SchemaDescription` carries — puts `authors` before `posts`, i.e. the parent first, which is the
 * one order Postgres refuses.
 *
 * A self-reference is never a blocker: `drop table` takes the table's OWN constraints with it, so
 * a tree table needs no `drop constraint` of its own.
 *
 * A cycle between two doomed tables has no safe order at all, so one of them is chosen and the
 * keys pointing at it are dropped first. That is the only case that emits a statement here — every
 * other inbound key belongs to a table that SURVIVES, which `generate.ts` handles beside the entity
 * that still owns the column.
 */
export function dropOrder(dropped: readonly TableDescription[]): DropOrder {
  const remaining = [...dropped];
  const tables: TableDescription[] = [];
  const constraints: string[] = [];
  while (remaining.length > 0) {
    const free = remaining.findIndex(
      (table) =>
        !remaining.some(
          (other) =>
            other.name !== table.name &&
            other.foreignKeys.some((key) => key.referencedTable === table.name),
        ),
    );
    const index = free === -1 ? 0 : free;
    const next = remaining[index] as TableDescription;
    if (free === -1) {
      for (const other of remaining) {
        if (other.name === next.name) continue;
        constraints.push(...referencesFrom(other, next.name));
      }
    }
    tables.push(next);
    remaining.splice(index, 1);
  }
  return { tables, constraints };
}
