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

const KEYS = "pg_constraint where contype = 'f' and conparentid = 0";

/**
 * The keys on the index `leaving` taken off, `between` run, and the same keys put back `not valid`: one
 * `do` block, so the runner's own short transaction holds all of it (`migration-step.ts`) under
 * `lock_timeout`. Nothing in it reads a row. Then each key to those columns is validated, in a block
 * that stops no write. One that was valid is again: its rule held all along. One left `not valid` over
 * rows that break it stays so, which is no failure of this step. So nothing is remembered of a key, and
 * both can run twice: the step starts again from its first statement after a failure.
 */
export function swapUnderKeys(
  table: string,
  leaving: { readonly name: string; readonly columns: readonly string[] },
  between: readonly string[],
): readonly string[] {
  const columns = [...leaving.columns].sort().map((name) => literal(name).text);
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
                          obj_description(oid, 'pg_constraint')))
    into drops, adds from ${KEYS} and conindid = ${relation(leaving.name)};
${each('drops')}
${between.map((statement) => `  ${statement}`).join('\n')}
${each('adds')}`),
    block(`declare
  one text;
begin
  for one in select format('alter table %s validate constraint %I', conrelid::regclass, conname)
    from ${KEYS} and not convalidated and confrelid = ${relation(table)}
     and array(select attname::text from pg_attribute where attrelid = confrelid and attnum = any (confkey)
               order by attname collate "C") = array[${columns.join(', ')}]
  loop
    begin execute one; exception when foreign_key_violation then null; end;
  end loop;`),
  ];
}
