// Single responsibility: a unique index that foreign keys stand on, replaced. Postgres ties a key to
// the ONE index it was added over and refuses that index's drop (`2BP01`), and a key added while both
// indexes exist takes the older one again. So the keys leave the old index, it goes, and they come
// back over what is left: in one block, which is one transaction, with no moment without the rule.
//
// WHICH keys is asked of the server when the block runs, by the index they stand on. No record knows:
// a key may have a name a hand gave it, and stand on this index or on the primary key's over the same
// column, whichever was there first when the key was made.

import type { IndexDescriptionLike } from './entity-shape';
import { indexShape } from './index-ddl';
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
  stagingName(index: IndexDescriptionLike): string;
}

export const NO_KEYS_UNDER_INDEXES: KeysUnderIndexes = {
  held: () => false,
  stagingName: (index) => stagingNameFor(index, new Set()),
};

/**
 * `create index … if not exists` reads any relation of the name as built, and the swap then gives it
 * the index's own. `taken` is every name a migration knows. One it does not, an index made by hand or
 * left by a migration since deleted, is told apart by the definition the name carries.
 */
export function stagingNameFor(index: IndexDescriptionLike, taken: ReadonlySet<string>): string {
  const shape = Bun.hash.crc32(indexShape(index)).toString(16).padStart(8, '0');
  for (let nth = 1; ; nth += 1) {
    const name = bounded(`${index.name}_next${nth === 1 ? '' : nth}_${shape}`);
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
const KEY = "format('%s.%I', conrelid::regclass, conname)";
/**
 * The keys the last swap of this SESSION took off valid, for the validate after it: a `do` block
 * answers nothing, and `migrate()` holds one session for the whole run. Empty is not known.
 */
const SWAPPED = 'x.swapped_keys';

/** All that makes an index the one it is, but its name. */
const definition = (index: string): string =>
  `(select row(indnatts, indnkeyatts, indisunique, indkey::text, indcollation::text, indclass::text, indoption::text, indexprs::text, indpred::text)::text from pg_index where indexrelid = ${relation(index)})`;

/**
 * The keys on the index `leaving` taken off, `between` run, and the same keys put back `not valid`: one
 * `do` block, so the runner's own short transaction holds all of it (`migration-step.ts`) under
 * `lock_timeout`. Nothing in it reads a row. Then each key it took off valid is validated, in a block
 * that stops no write: its rule held all along. One somebody left `not valid` stays so, unread.
 *
 * Both can run twice: a step that failed starts again from its first statement. A swap that was done
 * finds the index gone, or its name on what was built as `staged`, and cannot say any more which keys
 * were valid. Then every key to those columns is tried, and one over rows that break it stays as it
 * was, which is no failure of this step.
 */
export function swapUnderKeys(
  table: string,
  leaving: { readonly name: string; readonly columns: readonly string[] },
  between: readonly string[],
  staged?: string,
): readonly string[] {
  const columns = [...leaving.columns].sort().map((name) => literal(name).text);
  const wasDone = [
    `${relation(leaving.name)} is null`,
    ...(staged === undefined ? [] : [`${definition(leaving.name)} = ${definition(staged)}`]),
  ].join('\n    or ');
  return [
    block(`declare
  drops text[];
  adds text[];
  swapped text[];
  one text;
begin
  select array_agg(format('alter table %s drop constraint %I', conrelid::regclass, conname)),
         array_agg(format('alter table %1$s add constraint %2$I %3$s; comment on constraint %2$I on %1$s is %4$L',
                          conrelid::regclass, conname,
                          pg_get_constraintdef(oid) || case when convalidated then ' not valid' else '' end,
                          obj_description(oid, 'pg_constraint'))),
         array_agg(${KEY}) filter (where convalidated)
    into drops, adds, swapped from ${KEYS} and conindid = ${relation(leaving.name)};
  perform set_config('${SWAPPED}', case when ${wasDone}
    then '' else coalesce(swapped, '{}')::text end, false);
${each('drops')}
${between.map((statement) => `  ${statement}`).join('\n')}
${each('adds')}`),
    block(`declare
  swapped text[] := nullif(current_setting('${SWAPPED}', true), '');
  one text;
begin
  for one in select format('alter table %s validate constraint %I', conrelid::regclass, conname)
    from ${KEYS} and not convalidated and confrelid = ${relation(table)}
     and array(select attname::text from pg_attribute where attrelid = confrelid and attnum = any (confkey)
               order by attname collate "C") = array[${columns.join(', ')}]
     and (swapped is null or ${KEY} = any (swapped))
  loop
    begin execute one; exception when foreign_key_violation then null; end;
  end loop;`),
  ];
}
