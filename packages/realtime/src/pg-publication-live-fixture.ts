// TEST-ONLY. The live fixture of the publication tests: the server probe, the names every case
// shares, and `useLiveDatabase`, which owns each test's tables and publication so that none
// inherits one.
//
// `ready` is false unless a server with `wal_level = logical` is configured (see
// `pg-publication.live.test.ts`). The part that runs those suites exports `TEST_REPLICATION_URL`:
// `scripts/lib/test-service-coverage.ts` holds every `live` part to it, by the live suites that
// read it themselves (`replicator.live.test.ts`).
//
// Coverage counts this file as source, unreached without that server. A `.live.test.ts` name hid it
// from coverage, but bun may load an importer first, and the file then registers no test of its own.

import { afterAll, beforeAll, beforeEach } from 'bun:test';
import { type PostgresChangeFeed, postgresChangeFeed } from './changefeed';
import { PgConnection } from './pg-connection';
import { bunPgStream, parsePgUrl } from './pg-socket';

export const url =
  Bun.env['TEST_REPLICATION_URL'] ?? Bun.env['TEST_DATABASE_URL'] ?? Bun.env['DATABASE_URL'];

export const PUBLICATION = 'x_pub_live';
export const POSTS = 'x_pub_live_posts';
export const USERS = 'x_pub_live_users';
export const OPERATOR_TABLE = 'x_pub_live_audit';
export const PARTED = 'x_pub_live_parted';
export const SCOPED = 'x_pub_live_scoped';
export const SLOTS = [
  'x_pub_live_created',
  'x_pub_live_extended',
  'x_pub_live_refused',
  'x_pub_live_parted',
] as const;
export const OUTSIDER = 'x_pub_live_outsider';

export const connect = async (target = url ?? ''): Promise<PgConnection> => {
  const parsed = parsePgUrl(target);
  return PgConnection.open({
    stream: await bunPgStream(parsed),
    user: parsed.user,
    password: parsed.password,
    database: parsed.database,
    applicationName: 'ultimate-live-test',
  });
};

/** Probed with a bound, so an unreachable host reads as "skip" rather than a TCP timeout. */
const logicalWal = async (): Promise<boolean> => {
  const probe = (async () => {
    try {
      const connection = await connect();
      const [row] = await connection.query('SHOW wal_level');
      await connection.close();
      return row?.[0] === 'logical';
    } catch {
      return false;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<boolean>((resolve) => {
    // real-clock: bounds a TCP dial to a database host that may never answer
    timer = setTimeout(() => resolve(false), 2_000);
    timer.unref?.();
  });
  const answer = await Promise.race([probe, expiry]);
  clearTimeout(timer);
  return answer;
};

export const ready = url !== undefined && url !== '' && (await logicalWal());

/** `FOR TABLES IN SCHEMA` is Postgres 15's: below it the schema case is reported skipped. */
export const schemaPublications =
  ready &&
  (await (async () => {
    const connection = await connect();
    const [row] = await connection.query('SHOW server_version_num');
    await connection.close();
    return Number(row?.[0]) >= 150000;
  })());

/** `file_fdw` is contrib: an external server built without it skips the foreign-partition case. */
export const fileFdw =
  ready &&
  (await (async () => {
    const connection = await connect();
    const rows = await connection.query(
      "SELECT 1 FROM pg_available_extensions WHERE name = 'file_fdw'",
    );
    await connection.close();
    return rows.length > 0;
  })());

export const feedFor = (
  slot: string,
  entities: readonly string[],
  target = url ?? '',
): PostgresChangeFeed =>
  postgresChangeFeed({ url: target, slot, publication: PUBLICATION, entities });

/** Registers the hooks of one live `describe`, and answers the helpers its tests share. */
export function useLiveDatabase() {
  let connection: PgConnection;
  /** The test's own session, forwarded: `connection` is opened once the hooks run. */
  const sql = { query: (...args: Parameters<PgConnection['query']>) => connection.query(...args) };

  const members = async (): Promise<string[]> =>
    (
      await sql.query(
        `SELECT tablename FROM pg_publication_tables WHERE pubname = '${PUBLICATION}' ` +
          'ORDER BY tablename',
      )
    ).map((row) => row[0] ?? '');

  const reset = async (): Promise<void> => {
    await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
    await sql.query(
      'SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots ' +
        `WHERE slot_name IN (${SLOTS.map((slot) => `'${slot}'`).join(', ')})`,
    );
    await sql.query(`DROP TABLE IF EXISTS ${POSTS}, ${USERS}, ${OPERATOR_TABLE}, ${PARTED}`);
    await sql.query(`DROP ROLE IF EXISTS ${OUTSIDER}`);
  };

  beforeAll(async () => {
    connection = await connect();
  });

  // Whether the publication exists is what each test is about, so none inherits one.
  beforeEach(async () => {
    await reset();
    for (const table of [POSTS, USERS, OPERATOR_TABLE]) {
      await sql.query(`CREATE TABLE ${table} (id text PRIMARY KEY)`);
      await sql.query(`ALTER TABLE ${table} REPLICA IDENTITY FULL`);
    }
  });

  afterAll(async () => {
    if (connection === undefined) return;
    await reset();
    await connection.close();
  });

  /** `PARTED`, partitioned by day, with one partition per year named. */
  const partitioned = async (years: readonly number[]): Promise<void> => {
    await sql.query(
      `CREATE TABLE ${PARTED} (id text NOT NULL, day date NOT NULL) PARTITION BY RANGE (day)`,
    );
    for (const year of years) {
      await sql.query(
        `CREATE TABLE ${PARTED}_${year} PARTITION OF ${PARTED} ` +
          `FOR VALUES FROM ('${year}-01-01') TO ('${year + 1}-01-01')`,
      );
    }
    await sql.query(`ALTER TABLE ${PARTED} REPLICA IDENTITY FULL`);
  };

  /** The tables the publication names itself, as `pg_publication_rel` records them. */
  const explicitMembers = async (): Promise<string[]> =>
    (
      await sql.query(
        'SELECT r.prrelid::regclass::text FROM pg_publication_rel r ' +
          `JOIN pg_publication p ON p.oid = r.prpubid WHERE p.pubname = '${PUBLICATION}' ORDER BY 1`,
      )
    ).map((row) => row[0] ?? '');

  const boot = async (entities: readonly string[]): Promise<void> => {
    const feed = feedFor(SLOTS[3], entities);
    try {
      await feed.start({ onChange: () => undefined });
    } finally {
      await feed.stop();
    }
  };

  return { sql, members, partitioned, explicitMembers, boot };
}
