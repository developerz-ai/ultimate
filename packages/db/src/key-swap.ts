// Single responsibility: a unique index that foreign keys stand on, replaced. Postgres ties a key to
// the ONE index it was added over and refuses that index's drop (`2BP01`), and a key added while both
// indexes exist takes the older one again. So the keys leave the old index, it goes, and they come
// back over what is left: in one block, which is one transaction, with no moment without the rule.
//
// WHICH keys is asked of the server when the block runs, by the index they stand on. No record knows:
// a key may have a name a hand gave it, and stand on this index or on the primary key's over the same
// column, whichever was there first when the key was made.

import { bounded } from './same-tenant';
import { identifier, literal } from './sql';

/** What a migration knows of its unique indexes that a foreign key may stand on. */
export interface KeysUnderIndexes {
  /**
   * Whether a key points at exactly `columns` of `table`, on either side of this migration, and it
   * replaces a unique index over them with another. False for one that no other stands in for: a key
   * on it has nothing to go to, and the server refuses the drop.
   */
  held(table: string, columns: readonly string[]): boolean;
  /** The name `index` is built under beside the one it replaces: no relation's, before or after. */
  stagingName(index: string): string;
}

export const NO_KEYS_UNDER_INDEXES: KeysUnderIndexes = {
  held: () => false,
  stagingName: (index) => stagingNameFor(index, new Set()),
};

/** `taken` is every relation's name: `create index … if not exists` reads any of them as built. */
export function stagingNameFor(index: string, taken: ReadonlySet<string>): string {
  for (let nth = 1; ; nth += 1) {
    const name = bounded(`${index}_next${nth === 1 ? '' : nth}`);
    if (!taken.has(name)) return name;
  }
}

/** A `do` block, under a tag no name inside `body` closes: an identifier may hold a `$`. */
function block(body: string): string {
  let tag = 'swap';
  while (body.includes(`$${tag}$`)) tag += '_';
  return `do $${tag}$\n${body}\nend $${tag}$;`;
}

const relation = (name: string): string => `to_regclass(${literal(identifier(name).text).text})`;
const each = (list: string): string =>
  `  foreach one in array coalesce(${list}, '{}') loop execute one; end loop;`;

/**
 * Opens the comment of a key that was validated until the swap: the one record of it that is there when
 * the step runs again after a failure. A key left `not valid` on purpose, over rows that break it, has
 * none, and so is never validated. What the comment said is kept behind it, and is all of it after.
 */
const MARK = literal('[x db migrate validates this key] ').text;
const KEYS =
  "pg_constraint cross join lateral obj_description(oid, 'pg_constraint') as said\n   where contype = 'f'";

/**
 * The keys on the index `leaving` taken off, `between` run, and the same keys put back `not valid`: one
 * `do` block, so the runner's own short transaction holds all of it (`migration-step.ts`) under
 * `lock_timeout`. Nothing in it reads a row. Then those of them that were validated are again, in a
 * block that stops no write. Both can run twice, since the step starts again from its first statement
 * after a failure.
 */
export function swapUnderKeys(
  table: string,
  leaving: string,
  between: readonly string[],
): readonly string[] {
  return [
    block(`declare
  drops text[];
  adds text[];
  one text;
begin
  select array_agg(format('alter table %s drop constraint %I', conrelid::regclass, conname)),
         array_agg(format('alter table %1$s add constraint %2$I %3$s; comment on constraint %2$I on %1$s is %4$L',
                          conrelid::regclass, conname,
                          pg_get_constraintdef(oid) || case when convalidated then ' not valid' else '' end,
                          case when convalidated then ${MARK} || replace(coalesce(said, ''), ${MARK}, '') else said end))
    into drops, adds from ${KEYS} and conparentid = 0 and conindid = ${relation(leaving)};
${each('drops')}
${between.map((statement) => `  ${statement}`).join('\n')}
${each('adds')}`),
    block(`declare
  one text;
begin
  for one in select format('alter table %1$s validate constraint %2$I; comment on constraint %2$I on %1$s is %3$L',
                           conrelid::regclass, conname, nullif(replace(said, ${MARK}, ''), ''))
    from ${KEYS} and confrelid = ${relation(table)} and starts_with(said, ${MARK})
  loop execute one; end loop;`),
  ];
}
