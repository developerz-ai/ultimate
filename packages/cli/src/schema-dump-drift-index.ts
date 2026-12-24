// Single responsibility: an index the dump holds and nothing declares, read and put into words. A
// plain one is an access path every write pays for, so its fix leads with the drop. A UNIQUE one is
// a rule — "one live invite per address" — so its fix leads with the entity line that keeps it, and
// a drop is only ever said of a copy: the same keys and rows, held by an index that stays.

import { errorDocsUrl } from '@ultimat3/core';
import type { EntityDescriptionLike } from '@ultimat3/db';
import type { SchemaDumpFile } from '@ultimat3/db/schema-dump';
import { SCHEMA_DUMP_DIR } from './db-schema-dump';
import { MIGRATIONS_DIR } from './migrations';
import type { Finding } from './output';
import { indexesEntry } from './schema-dump-drift-entry';
import { quoteArg } from './shell-quote';

export interface DumpedIndex {
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  /** Everything past the table, as Postgres prints it: `USING btree (email) WHERE (…)`. */
  readonly definition: string;
  readonly path: string;
}

/** One `CREATE [UNIQUE] INDEX name ON [ONLY] schema.table …;` of `pg_get_indexdef`, quoted only when it must be. */
const DUMP_INDEX =
  /^CREATE (UNIQUE )?INDEX (?:"((?:[^"]|"")+)"|(\S+)) ON (?:ONLY )?(?:"(?:[^"]|"")+"|[^\s."]+)\.(?:"((?:[^"]|"")+)"|(\S+)) ([\s\S]*?);$/gm;

const unquoted = (quoted: string | undefined, bare: string | undefined): string =>
  quoted === undefined ? (bare ?? '') : quoted.replaceAll('""', '"');

/** The app's own: `framework/` holds the tables the framework's migrations own, which it declares. */
export const dumpedIndexes = (committed: readonly SchemaDumpFile[]): readonly DumpedIndex[] =>
  committed
    .filter((file) => file.path.startsWith('05_indexes/'))
    .flatMap((file) =>
      [...file.content.matchAll(DUMP_INDEX)].map((match) => ({
        name: unquoted(match[2], match[3]),
        table: unquoted(match[4], match[5]),
        unique: match[1] !== undefined,
        definition: match[6] ?? '',
        path: file.path,
      })),
    );

const DUMP_TABLE = /^create (?:unlogged )?table "((?:[^"]|"")+)"/m;
const KEY_CONSTRAINT = /^ {2}constraint "((?:[^"]|"")+)" (?:PRIMARY KEY|UNIQUE) (\(.*\)),?$/gm;

/** The index behind each PRIMARY KEY and UNIQUE constraint, which the dump keeps on its table. */
export const constraintIndexes = (committed: readonly SchemaDumpFile[]): readonly DumpedIndex[] =>
  committed
    .filter((file) => file.path.startsWith('04_tables/'))
    .flatMap((file) =>
      [...file.content.matchAll(KEY_CONSTRAINT)].map((match) => ({
        name: unquoted(match[1], undefined),
        table: unquoted(DUMP_TABLE.exec(file.content)?.[1], undefined),
        unique: true,
        definition: `USING btree ${match[2] ?? ''}`,
        path: file.path,
      })),
    );

const ownMigration = `a hand-written migration of its own under ${MIGRATIONS_DIR} with -- transaction: false`;
const dropOf = (name: string): string =>
  `DROP INDEX CONCURRENTLY IF EXISTS "${name.replaceAll('"', '""')}";`;
const UNDECLARED = 'which neither the newest migration snapshot nor any entity declares';

/** `keepers`: every index that stays, whatever becomes of this one. */
function wordsFor(
  index: DumpedIndex,
  entity: EntityDescriptionLike | undefined,
  keepers: readonly DumpedIndex[],
): Pick<Finding, 'cause' | 'fix'> {
  const { name, table, definition } = index;
  if (!index.unique) {
    return {
      cause: `the schema dump holds index "${name}" on table "${table}", ${UNDECLARED}: every write maintains an index nothing asked for`,
      fix: `${dropOf(name)}   # ${ownMigration}. Meant to keep it: declare it in the "${table}" entity's indexes: [...], then x db gen "<change>"`,
    };
  }
  const held = `the schema dump holds unique index "${name}" on table "${table}"`;
  const twin = keepers.find(
    (one) => one.unique && one.table === table && one.definition === definition,
  );
  if (twin !== undefined) {
    return {
      cause: `${held}, a copy of "${twin.name}": the same keys over the same rows, so every write maintains both and either one holds the rule`,
      fix: `${dropOf(name)}   # ${ownMigration}; "${twin.name}" keeps the rule`,
    };
  }
  const cause = `${held}, ${UNDECLARED}: it enforces a rule no entity states — one row per ${definition.replace(/^USING btree /, '').replaceAll('\n', ' ')}`;
  const keep = `leave "${name}" in place: it is what refuses the second row`;
  if (entity === undefined) {
    return {
      cause,
      fix: `x entities list --json   # none is over table "${table}", so there is no indexes: [...] to add it to: ${keep}`,
    };
  }
  const entry = indexesEntry(definition, entity);
  const generate = `x db gen ${quoteArg(`declare ${name}`)}`;
  if (entry === undefined) {
    return {
      cause,
      fix: `x entities show ${quoteArg(entity.name)} --json   # ${keep}. The dump gives no entry to paste for it: where that entity can state the rule, in indexes: [...] or invariants, add it, then ${generate}`,
    };
  }
  return {
    cause,
    fix: `indexes: [${entry}]   # add this entry to entity('${entity.name}'), then ${generate}. The entity may name it otherwise: "${name}" is then a copy, and goes only once ${SCHEMA_DUMP_DIR} holds both`,
  };
}

export const undeclaredIndex = (
  index: DumpedIndex,
  entity: EntityDescriptionLike | undefined,
  keepers: readonly DumpedIndex[],
): Finding => ({
  code: 'X_DB_INDEX_UNDECLARED',
  ...wordsFor(index, entity, keepers),
  docs: errorDocsUrl('X_DB_INDEX_UNDECLARED'),
  at: `${SCHEMA_DUMP_DIR}/${index.path}`,
});
