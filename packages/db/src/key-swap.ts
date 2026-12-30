// Single responsibility: a unique index that foreign keys stand on, replaced. Postgres ties a key to
// the ONE index it was added over and refuses that index's drop (`2BP01`), and a key added while both
// indexes exist takes the older one again. So the keys leave the old index, it goes, and they come
// back over the new one: in one block, which is one transaction, with no moment without the rule.

import {
  dropForeignKeyIfExists,
  replaceForeignKeyNotValid,
  validateConstraint,
} from './foreign-key';
import type { ForeignKeyDescription } from './introspect';
import { bounded } from './same-tenant';

/** A foreign key and the table it is on. */
export interface OwnedKey {
  readonly table: string;
  readonly key: ForeignKeyDescription;
}

/**
 * The keys that stand on a unique index over exactly `columns` of `table`, when this migration
 * replaces that index with another over the same columns. Empty for every other index: one with no
 * key on it, and one no other unique index stands in for, whose removal the server refuses.
 */
export interface KeysUnderIndexes {
  /** Once the migration is through: what `up` puts back. */
  after(table: string, columns: readonly string[]): readonly OwnedKey[];
  /** On the way back, when the index goes: what stands on it then, so what `down` puts back. */
  before(table: string, columns: readonly string[]): readonly OwnedKey[];
  /** Whether any key is on it on either side, one the transactional step drops included. */
  held(table: string, columns: readonly string[]): boolean;
  /** The name `index` is built under beside the one it replaces: no relation's, before or after. */
  stagingName(index: string): string;
}

export const NO_KEYS_UNDER_INDEXES: KeysUnderIndexes = {
  after: () => [],
  before: () => [],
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

/** A tag no name inside `body` closes: an identifier may hold a `$`. */
function dollarQuoted(body: string): string {
  let tag = 'swap';
  while (body.includes(`$${tag}$`)) tag += '_';
  return `do $${tag}$\nbegin\n${body}\nend $${tag}$;`;
}

/**
 * `keys` taken off, `between` run, `keys` put back `not valid`: one `do` block, so the runner's own
 * short transaction holds all of it (`migration-step.ts`) under `lock_timeout`. Nothing in it reads a
 * row. Then each key is validated, a statement of its own that stops no write. Every line can run
 * twice, since the step starts again from its first statement after a failure.
 */
export function swapUnderKeys(
  keys: readonly OwnedKey[],
  between: readonly string[],
): readonly string[] {
  const body = [
    ...keys.map(({ table, key }) => dropForeignKeyIfExists(table, key.name)),
    ...between,
    ...keys.map(({ table, key }) => replaceForeignKeyNotValid(table, key)),
  ];
  return [
    dollarQuoted(body.map((statement) => `  ${statement}`).join('\n')),
    ...keys.map(({ table, key }) => validateConstraint(table, key.name)),
  ];
}
