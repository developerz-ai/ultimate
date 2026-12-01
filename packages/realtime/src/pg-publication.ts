// Single responsibility: the replicator's publication, ensured at boot — created FOR every entity
// table when missing, extended by the entity tables it lacks when present, never shrunk. The one
// way an app gets it: a migration is `x db gen`'s, and `FOR ALL TABLES` needs a superuser.

import { logger, stringField } from '@ultimat3/core';
import { ReplicationFailedError } from './errors';
import type { PgConnection } from './pg-connection';
import { assertIdentifier } from './pg-identifier';
import { REPLICATION_GRANT_WARNING } from './pg-wire';

/** What `ensurePublication` did — `added` is sorted, and empty when the publication was complete. */
export interface PublicationOutcome {
  readonly created: boolean;
  readonly added: readonly string[];
}

/**
 * Ensures `publication` carries every table in `entities`.
 *
 * `FOR TABLE`, because a table's OWNER may publish it without a superuser — and the app role that
 * ran the migrations owns every entity table. Membership is read through `pg_publication_tables`,
 * which also expands `FOR ALL TABLES` and `FOR TABLES IN SCHEMA`, so an operator's broader
 * publication is recognised as complete rather than ALTERed into an error. Under the default
 * `publish_via_partition_root = false` that view lists a partitioned table's partitions, never the
 * table, so a table also counts when the publication names it or a partitioned table above it
 * (`pg_publication_rel`, which holds a partitioned one with no partition yet), or covers it by
 * scope, `FOR ALL TABLES` or its schema, and Postgres can publish it (`pg_relation_is_publishable`:
 * never an UNLOGGED one). Never by its partitions: those listed today say nothing of the next one.
 * Read through the view alone, a published partitioned entity was ALTERed into 42710 on every
 * boot. Cast through `regclass` so a table on the search path compares by the bare name the
 * entity list uses.
 *
 * Never `DROP TABLE` from it: a table the operator added is theirs. A statement the role may not
 * run is refused with the exact statement to run as a role that may — the refusal preflight always
 * raised, now reached only when the boot could not fix it itself.
 */
export async function ensurePublication(
  connection: Pick<PgConnection, 'query'>,
  publication: string,
  entities: ReadonlySet<string>,
): Promise<PublicationOutcome> {
  assertIdentifier('publication', publication);
  const tables = [...entities].map((name) => assertIdentifier('entity', name)).sort();
  // The server's version rides on the existence check: a schema scope is read only where one exists.
  const exists = await connection.query(
    `SELECT current_setting('server_version_num'), pubviaroot FROM pg_publication WHERE pubname = '${publication}'`,
  );
  if (exists.length === 0) {
    const unloggedNew = await connection.query(unloggedBelowSql(tables));
    if (unloggedNew.length > 0) throw unpublishablePartitions(unloggedNew);
    const create = `CREATE PUBLICATION ${publication} FOR TABLE ${tables.join(', ')}`;
    await attempt(connection, create, `no publication named "${publication}" exists`);
    logger.info('realtime.publication.created', { publication, tables });
    return { created: true, added: tables };
  }
  const schemas = Number(exists[0]?.[0]) >= SCHEMA_PUBLICATIONS_FROM;
  const viaRoot = exists[0]?.[1] === 't';
  const members = await connection.query(membersSql(publication, schemas, tables));
  // 'u' rows are not members: an entity with an UNLOGGED partition, whose rows that partition's
  // writes would never stream, whatever the publication carries.
  const unlogged = members.filter((row) => row[1] === 'u' || row[1] === 'x');
  if (unlogged.length > 0) throw unpublishablePartitions(unlogged);
  // Under `publish_via_partition_root` a partition below a covered table reaches the stream under
  // that ancestor's name, never its own: no ALTER changes that, so such an entity is refused.
  const remapped = new Set(members.filter((row) => row[1] === 't').map((row) => row[0]));
  const under = tables.filter((name) => remapped.has(name));
  if (under.length > 0) throw remappedToAncestor(publication, under);
  const present = new Set(members.map((row) => row[0]));
  const missing = tables.filter((name) => !present.has(name));
  if (missing.length === 0) return { created: false, added: [] };
  // The same question of what the ALTER would add: a parent added over an entity partition renames
  // it in the stream, and the next boot would refuse what this one let through.
  if (viaRoot) {
    const below = await connection.query(descendantsSql(missing));
    const renamed = new Set(below.map((row) => row[0]));
    const shadowed = tables.filter((name) => renamed.has(name));
    if (shadowed.length > 0) throw remappedToAncestor(publication, shadowed);
  }
  const alter = `ALTER PUBLICATION ${publication} ADD TABLE ${missing.join(', ')}`;
  await attempt(connection, alter, `publication "${publication}" lacks ${missing.join(', ')}`);
  logger.info('realtime.publication.extended', { publication, tables: missing });
  return { created: false, added: missing };
}

/** `FOR TABLES IN SCHEMA`, and its catalog `pg_publication_namespace`, arrived in Postgres 15. */
const SCHEMA_PUBLICATIONS_FROM = 150000;

/** A relation of `c` that a publication can carry: a table or partitioned table Postgres publishes. */
const PUBLISHABLE = "c.relkind IN ('r', 'p') AND pg_relation_is_publishable(c.oid)";

/**
 * Every table `publication` carries, by `regclass` text: what `pg_publication_tables` lists, and
 * every table in the partition tree of one it covers — by name, `FOR ALL TABLES`, or a schema it
 * names (`schemas`, on a server that has them). Only what Postgres can publish: the view lists an
 * UNLOGGED partition of a named table, whose writes reach no WAL, so it is filtered like the rest.
 * Each row's second column is 't' when the stream carries that table under an ancestor's name
 * instead (`publish_via_partition_root`).
 */
const membersSql = (publication: string, schemas: boolean, entities: readonly string[]): string =>
  `WITH pub AS (SELECT oid, puballtables, pubviaroot FROM pg_publication WHERE pubname = '${publication}'), ` +
  'covered AS (SELECT rel.prrelid AS oid FROM pg_publication_rel rel JOIN pub ON pub.oid = rel.prpubid ' +
  "UNION SELECT c.oid FROM pg_class c, pub WHERE pub.puballtables AND c.relkind IN ('r', 'p')" +
  (schemas
    ? ' UNION SELECT c.oid FROM pg_class c ' +
      'JOIN pg_publication_namespace ns ON ns.pnnspid = c.relnamespace ' +
      "JOIN pub ON pub.oid = ns.pnpubid WHERE c.relkind IN ('r', 'p')"
    : '') +
  ') ' +
  // Joined by name, never cast through `regclass` input: that needs USAGE on the schema, and a
  // published table in one the role cannot use would abort the read of every other.
  "SELECT c.oid::regclass::text, 'f' FROM pg_publication_tables listed " +
  'JOIN pg_namespace n ON n.nspname = listed.schemaname ' +
  'JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = listed.tablename ' +
  `WHERE listed.pubname = '${publication}' AND ${PUBLISHABLE} ` +
  `UNION SELECT c.oid::regclass::text, 'f' FROM covered JOIN pg_class c ON c.oid = covered.oid WHERE ${PUBLISHABLE} ` +
  // A partition below a covered table: 't' when the publication sends it under that ancestor.
  "UNION SELECT c.oid::regclass::text, CASE WHEN pub.pubviaroot AND tree.level > 0 THEN 't' ELSE 'f' END " +
  'FROM pub, covered, pg_partition_tree(covered.oid) tree ' +
  `JOIN pg_class c ON c.oid = tree.relid WHERE ${PUBLISHABLE} ` +
  `UNION ${unloggedBelowSql(entities)}`;

/**
 * Each partition below an entity that Postgres cannot publish, as `[partition, kind]`: 'u' for an
 * UNLOGGED one, 'x' for a foreign table. The entity itself is publishable, but a row routed to such
 * a partition reaches no WAL, so its changes never stream.
 */
const unloggedBelowSql = (entities: readonly string[]): string =>
  "SELECT tree.relid::regclass::text, CASE WHEN part.relkind = 'f' THEN 'x' ELSE 'u' END FROM unnest(ARRAY[" +
  entities.map((name) => `'${name}'`).join(', ') +
  // `to_regclass`, not a cast: an entity whose table is not migrated yet reaches the CREATE or
  // ALTER below, whose failure `attempt` explains, instead of dying here as a raw cast error.
  ']::text[]) added, pg_partition_tree(to_regclass(added)) tree ' +
  'JOIN pg_class part ON part.oid = tree.relid ' +
  'WHERE tree.level > 0 AND NOT pg_relation_is_publishable(tree.relid)';

/** Every partition below `tables` (validated identifiers), by `regclass` text. */
const descendantsSql = (tables: readonly string[]): string =>
  'SELECT tree.relid::regclass::text FROM unnest(ARRAY[' +
  tables.map((name) => `'${name}'`).join(', ') +
  ']::text[]) added, pg_partition_tree(to_regclass(added)) tree WHERE tree.level > 0';

/**
 * A name placed in prose or in a `--` comment: a control character (a line break ends the comment,
 * so the rest of the name would run as SQL) or a line separator is shown as `\uXXXX`, and a literal
 * backslash as `\\`, so a name spelled `\u000a` never reads as one holding a line break. A name in
 * a statement is not this: it is the `regclass` text, which Postgres itself quotes.
 */
const visible = (name: string): string =>
  Array.from(name, (char) => {
    const code = char.charCodeAt(0);
    const control =
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    if (control) return `\\u${code.toString(16).padStart(4, '0')}`;
    return char === '\\' ? '\\\\' : char;
  }).join('');

/**
 * A partitioned entity with a partition that reaches no WAL: no publication change fixes it. An
 * UNLOGGED one can be made logged; a foreign table cannot (`SET LOGGED` is refused for it), so it
 * is replaced in a reviewed migration.
 */
const unpublishablePartitions = (
  rows: readonly (readonly (string | null)[])[],
): ReplicationFailedError => {
  const unlogged = rows.filter((row) => row[1] === 'u').map((row) => row[0] ?? '');
  const foreign = rows.filter((row) => row[1] === 'x').map((row) => row[0] ?? '');
  const parts = [
    ...(unlogged.length > 0 ? [`UNLOGGED partitions (${unlogged.map(visible).join(', ')})`] : []),
    ...(foreign.length > 0
      ? [`foreign-table partitions (${foreign.map(visible).join(', ')})`]
      : []),
  ];
  // An UNLOGGED partition is made logged in place. A foreign table cannot be, and dropping it
  // first would leave its range with no partition, so no statement is emitted for it: the
  // replacement is a reviewed migration.
  const fixes = unlogged.map((name) => `ALTER TABLE ${name} SET LOGGED;`);
  const replace =
    foreign.length > 0
      ? `replace ${foreign.map(visible).join(', ')} with a regular partition of the same bounds in a reviewed migration (a bare DROP leaves its range with no partition), then `
      : '';
  return new ReplicationFailedError({
    stage: 'preflight',
    detail: `an entity table has ${parts.join(' and ')}: their writes reach no WAL, so no change to them ever streams`,
    fix: `${fixes.join(' ')} -- ${replace}as its owner, restart the replicator`.trimStart(),
  });
};

/**
 * Entities a `publish_via_partition_root` publication sends under an ancestor's name: the
 * replicator would wait for changes to a table that never appears in the stream.
 */
const remappedToAncestor = (
  publication: string,
  tables: readonly string[],
): ReplicationFailedError =>
  new ReplicationFailedError({
    stage: 'preflight',
    detail: `publication "${publication}" publishes via the partition root, so ${tables.join(', ')} reach the stream under an ancestor's name, never their own`,
    fix: `ALTER PUBLICATION ${publication} SET (publish_via_partition_root = false); -- as its owner, then restart the replicator`,
  });

/**
 * Runs `statement`, or refuses with it. Only a server's ErrorResponse is this function's to
 * explain — a dead socket is not a privilege question, so anything else propagates unchanged.
 */
async function attempt(
  connection: Pick<PgConnection, 'query'>,
  statement: string,
  why: string,
): Promise<void> {
  try {
    await connection.query(statement);
  } catch (error) {
    if (!(error instanceof ReplicationFailedError)) throw error;
    const server = stringField(error, 'cause') ?? 'the server refused it';
    const [role] = await connection.query('SELECT current_user');
    throw new ReplicationFailedError({
      stage: 'preflight',
      detail: `${why}, and this role could not ${statement.split(' ')[0]?.toLowerCase()} it: ${server}`,
      fix: statementFix(statement, role?.[0]),
    });
  }
}

/**
 * The statement to run as a role that owns the tables, plus the `REPLICATION` role attribute
 * streaming needs — which no fix line named until one did. Every name in `statement` already
 * passed `assertIdentifier`; the role is quoted, because a role name is whatever the operator chose.
 */
function statementFix(statement: string, role: string | null | undefined): string {
  const who =
    typeof role === 'string' && role !== '' ? `"${role.replaceAll('"', '""')}"` : 'CURRENT_USER';
  return (
    `${statement}; -- as a role that owns those tables and holds CREATE on the database, then restart the replicator. ` +
    `And, if the role cannot stream yet: ALTER ROLE ${who} WITH REPLICATION; -- ` +
    REPLICATION_GRANT_WARNING
  );
}
