// The replicator ensures its publication against a REAL server, over the replication session it
// boots on: created FOR the entity tables, extended by the one it lacks, never shrunk — and a role
// that owns none of the tables is refused with the statement to run. The scripted half is
// `pg-publication.test.ts`; this is the proof `replication=database` accepts the DDL at all.
//
// Skips unless a server with `wal_level = logical` is configured. Locally:
//
//   docker run -d --name x-repl -e POSTGRES_PASSWORD=ultimate -e POSTGRES_USER=ultimate \
//     -p 5433:5432 postgres:17-alpine -c wal_level=logical
//   TEST_REPLICATION_URL=postgres://ultimate:ultimate@localhost:5433/postgres \
//     bun test ./packages/realtime/src/pg-publication.live.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PostgresChangeFeed, postgresChangeFeed } from './changefeed';
import { PgConnection } from './pg-connection';
import { bunPgStream, parsePgUrl } from './pg-socket';

const url =
  Bun.env['TEST_REPLICATION_URL'] ?? Bun.env['TEST_DATABASE_URL'] ?? Bun.env['DATABASE_URL'];

const PUBLICATION = 'x_pub_live';
const POSTS = 'x_pub_live_posts';
const USERS = 'x_pub_live_users';
const OPERATOR_TABLE = 'x_pub_live_audit';
const PARTED = 'x_pub_live_parted';
const SCOPED = 'x_pub_live_scoped';
const SLOTS = [
  'x_pub_live_created',
  'x_pub_live_extended',
  'x_pub_live_refused',
  'x_pub_live_parted',
] as const;
const OUTSIDER = 'x_pub_live_outsider';

const connect = async (target = url ?? ''): Promise<PgConnection> => {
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

const ready = url !== undefined && url !== '' && (await logicalWal());

/** `FOR TABLES IN SCHEMA` is Postgres 15's: below it the schema case is reported skipped. */
const schemaPublications =
  ready &&
  (await (async () => {
    const connection = await connect();
    const [row] = await connection.query('SHOW server_version_num');
    await connection.close();
    return Number(row?.[0]) >= 150000;
  })());

/** `file_fdw` is contrib: an external server built without it skips the foreign-partition case. */
const fileFdw =
  ready &&
  (await (async () => {
    const connection = await connect();
    const rows = await connection.query(
      "SELECT 1 FROM pg_available_extensions WHERE name = 'file_fdw'",
    );
    await connection.close();
    return rows.length > 0;
  })());

const feedFor = (
  slot: string,
  entities: readonly string[],
  target = url ?? '',
): PostgresChangeFeed =>
  postgresChangeFeed({ url: target, slot, publication: PUBLICATION, entities });

describe.skipIf(!ready)('live · the replicator ensures its publication', () => {
  let sql: PgConnection;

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
    sql = await connect();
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
    if (sql === undefined) return;
    await reset();
    await sql.close();
  });

  test('a missing publication is created FOR the entity tables at boot', async () => {
    const feed = feedFor(SLOTS[0], [POSTS, USERS]);
    await feed.start({ onChange: () => undefined });
    await feed.stop();
    expect(await members()).toEqual([POSTS, USERS]);
    const [all] = await sql.query(
      `SELECT puballtables FROM pg_publication WHERE pubname = '${PUBLICATION}'`,
    );
    expect(all?.[0]).toBe('f');
  });

  test('a publication lacking an entity table gains it, and keeps the operator’s own', async () => {
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${OPERATOR_TABLE}`);
    const feed = feedFor(SLOTS[1], [POSTS, USERS]);
    await feed.start({ onChange: () => undefined });
    await feed.stop();
    expect(await members()).toEqual([OPERATOR_TABLE, POSTS, USERS]);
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

  // Under the default `publish_via_partition_root = false`, `pg_publication_tables` lists a
  // partitioned member's partitions, never the table itself: a complete publication read as
  // lacking it, and the ALTER answered 42710 on every boot.
  test('a partitioned table published by name, with a partition, is complete: no ALTER', async () => {
    await partitioned([2026]);
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}`);
    await boot([POSTS, PARTED]);
    expect(await explicitMembers()).toEqual([PARTED, POSTS]);
  });

  test('a partitioned table published by name with no partition yet is complete', async () => {
    await partitioned([]);
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}`);
    await boot([POSTS, PARTED]);
    expect(await explicitMembers()).toEqual([PARTED, POSTS]);
  });

  test('FOR ALL TABLES covers a partitioned table with no partition yet: no ALTER', async () => {
    await partitioned([]);
    // Inserts only: a FOR ALL TABLES that published updates would refuse them, for the time this
    // test runs, on every table of the database without a replica identity.
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR ALL TABLES WITH (publish = 'insert')`);
    await boot([POSTS, PARTED]);
    expect(await explicitMembers()).toEqual([]);
  });

  test('FOR ALL TABLES does not cover an UNLOGGED table: refused, never passed', async () => {
    await sql.query(`ALTER TABLE ${USERS} SET UNLOGGED`);
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR ALL TABLES WITH (publish = 'insert')`);
    const failure = await boot([POSTS, USERS]).then(
      () => expect.unreachable('an unlogged table read as published'),
      (error: unknown) => error,
    );
    expect((failure as { code?: string }).code).toBe('X_REPLICATION_FAILED');
  });

  test.skipIf(!schemaPublications)(
    'TABLES IN SCHEMA covers a partitioned table with no partition yet: no ALTER',
    async () => {
      await partitioned([]);
      // The schema the fixture's tables were created in, whatever the search path names first.
      const [schema] = await sql.query('SELECT quote_ident(current_schema())');
      await sql.query(
        `CREATE PUBLICATION ${PUBLICATION} FOR TABLES IN SCHEMA ${schema?.[0]} ` +
          "WITH (publish = 'insert')",
      );
      await boot([POSTS, PARTED]);
      expect(await explicitMembers()).toEqual([]);
    },
  );

  test('a partitioned table under a published ancestor is covered: no ALTER', async () => {
    await partitioned([]);
    await sql.query(
      `CREATE TABLE ${PARTED}_mid PARTITION OF ${PARTED} ` +
        "FOR VALUES FROM ('2026-01-01') TO ('2028-01-01') PARTITION BY RANGE (day)",
    );
    await sql.query(
      `CREATE TABLE ${PARTED}_2026 PARTITION OF ${PARTED}_mid ` +
        "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
    );
    await sql.query(`ALTER TABLE ${PARTED}_mid REPLICA IDENTITY FULL`);
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}`);
    await boot([POSTS, `${PARTED}_mid`]);
    expect(await explicitMembers()).toEqual([PARTED, POSTS]);
  });

  test('an UNLOGGED partition under a published root is not covered: refused', async () => {
    await partitioned([]);
    await sql.query(
      `CREATE UNLOGGED TABLE ${PARTED}_2026 PARTITION OF ${PARTED} ` +
        "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
    );
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}`);
    const failure = await boot([POSTS, `${PARTED}_2026`]).then(
      () => expect.unreachable('an unlogged partition read as published'),
      (error: unknown) => error,
    );
    expect((failure as { code?: string }).code).toBe('X_REPLICATION_FAILED');
  });

  // Refused on its own account, not by a duplicate ADD: the parent is logged and publishable, and a
  // publication that does not name it would otherwise be ALTERed to carry a table that loses rows.
  test.each([
    ['names the parent', `FOR TABLE ${POSTS}, ${PARTED}`],
    ['does not name the parent', `FOR TABLE ${POSTS}`],
    ['does not exist', ''],
  ])(
    'a partitioned entity with an UNLOGGED partition is refused, whether the publication %s',
    async (_case, scope) => {
      await partitioned([]);
      await sql.query(
        `CREATE UNLOGGED TABLE ${PARTED}_2026 PARTITION OF ${PARTED} ` +
          "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
      );
      if (scope !== '') await sql.query(`CREATE PUBLICATION ${PUBLICATION} ${scope}`);
      const failure = await boot([POSTS, PARTED]).then(
        () => expect.unreachable('an entity whose partition reaches no WAL read as published'),
        (error: unknown) => error as { code?: string; fix?: string },
      );
      expect(failure.code).toBe('X_REPLICATION_FAILED');
      expect(JSON.stringify(failure)).toContain('UNLOGGED partitions');
      expect(await explicitMembers()).toEqual(
        scope === '' ? [] : scope.includes(PARTED) ? [PARTED, POSTS] : [POSTS],
      );
      // The emitted fix is the statement itself: run as written, it clears the refusal.
      await sql.query(failure.fix ?? '');
      await boot([POSTS, PARTED]);
      const [persistence] = await sql.query(
        `SELECT relpersistence FROM pg_class WHERE relname = '${PARTED}_2026'`,
      );
      expect(persistence?.[0]).toBe('p');
    },
  );

  // An entity whose table is not migrated yet: the CREATE's own refusal explains it, not a raw
  // `regclass` cast error from the partition question asked before it.
  test('an entity with no table yet reaches the CREATE failure, not a cast error', async () => {
    const failure = await boot(['x_pub_live_unmigrated']).then(
      () => expect.unreachable('an entity with no table booted'),
      (error: unknown) => error as { code?: string },
    );
    expect(failure.code).toBe('X_REPLICATION_FAILED');
    expect(JSON.stringify(failure)).toContain('no publication named');
  });

  // The same entity against a publication that exists: the ALTER's refusal names the statement, on
  // the path that also asks which partitions the ADD would shadow under `publish_via_partition_root`.
  test('an entity with no table yet reaches the ALTER failure on a partition-root publication', async () => {
    await sql.query(
      `CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS} WITH (publish_via_partition_root = true)`,
    );
    const failure = await boot([POSTS, 'x_pub_live_unmigrated']).then(
      () => expect.unreachable('an entity with no table booted'),
      (error: unknown) => error as { code?: string; fix?: string },
    );
    expect(failure.code).toBe('X_REPLICATION_FAILED');
    expect(failure.fix).toContain('ALTER PUBLICATION');
    expect(failure.fix).toContain('ADD TABLE x_pub_live_unmigrated');
  });

  // `SET LOGGED` is refused for a foreign table, and dropping it would orphan its range: the fix
  // line asks for a reviewed replacement.
  test.skipIf(!fileFdw)(
    'a partitioned entity with a foreign-table partition is refused, and not told SET LOGGED',
    async () => {
      await sql.query('CREATE EXTENSION IF NOT EXISTS file_fdw');
      await sql.query('DROP SERVER IF EXISTS x_pub_live_fdw CASCADE');
      await sql.query('CREATE SERVER x_pub_live_fdw FOREIGN DATA WRAPPER file_fdw');
      try {
        await partitioned([]);
        await sql.query(
          `CREATE FOREIGN TABLE ${PARTED}_2026 PARTITION OF ${PARTED} ` +
            "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01') SERVER x_pub_live_fdw " +
            "OPTIONS (filename '/dev/null', format 'csv')",
        );
        await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}`);
        const failure = await boot([POSTS, PARTED]).then(
          () => expect.unreachable('an entity with a foreign partition read as published'),
          (error: unknown) => error as { code?: string; fix?: string },
        );
        expect(failure.code).toBe('X_REPLICATION_FAILED');
        expect(JSON.stringify(failure)).toContain('foreign-table partitions');
        expect(JSON.stringify(failure)).not.toContain('SET LOGGED');
        // No statement is issued for it: a bare DROP leaves the range with no partition.
        expect(failure.fix).not.toContain('DROP FOREIGN');
        expect(failure.fix).toContain(`${PARTED}_2026`);
        expect(failure.fix).toContain('reviewed migration');
      } finally {
        await sql.query(`DROP TABLE IF EXISTS ${PARTED}`);
        await sql.query('DROP SERVER IF EXISTS x_pub_live_fdw CASCADE');
      }
    },
  );

  // A line break in a name would end the `--` comment of the fix line, and the rest of the name
  // would run as SQL when the fix is pasted as written.
  test.skipIf(!fileFdw)(
    'a foreign partition whose name holds a line break stays inside the fix line’s comment',
    async () => {
      await sql.query('CREATE EXTENSION IF NOT EXISTS file_fdw');
      await sql.query('DROP SERVER IF EXISTS x_pub_live_fdw CASCADE');
      await sql.query('CREATE SERVER x_pub_live_fdw FOREIGN DATA WRAPPER file_fdw');
      try {
        await partitioned([]);
        await sql.query(
          `CREATE UNLOGGED TABLE ${PARTED}_2026 PARTITION OF ${PARTED} ` +
            "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
        );
        await sql.query(
          `CREATE FOREIGN TABLE "${PARTED}_2027\nSELECT pg_sleep(0);--" PARTITION OF ${PARTED} ` +
            "FOR VALUES FROM ('2027-01-01') TO ('2028-01-01') SERVER x_pub_live_fdw " +
            "OPTIONS (filename '/dev/null', format 'csv')",
        );
        await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}`);
        const failure = await boot([POSTS, PARTED]).then(
          () => expect.unreachable('an entity with an unpublishable partition read as published'),
          (error: unknown) => error as { code?: string; fix?: string; cause?: string },
        );
        expect(failure.code).toBe('X_REPLICATION_FAILED');
        const comment = (failure.fix ?? '').slice((failure.fix ?? '').indexOf(' -- '));
        // The comment is one line: the name's break is shown as an escape, never emitted.
        expect(comment).not.toContain('\n');
        expect(comment).toContain('\\u000a');
        // Run as written, the fix makes the UNLOGGED partition logged and nothing else.
        await sql.query(failure.fix ?? '');
        const [persistence] = await sql.query(
          `SELECT relpersistence FROM pg_class WHERE relname = '${PARTED}_2026'`,
        );
        expect(persistence?.[0]).toBe('p');
      } finally {
        await sql.query(`DROP TABLE IF EXISTS ${PARTED}`);
        await sql.query('DROP SERVER IF EXISTS x_pub_live_fdw CASCADE');
      }
    },
  );

  test.skipIf(!schemaPublications)(
    'a partitioned child under a table only its schema publishes is covered: no ALTER',
    async () => {
      await sql.query(`DROP SCHEMA IF EXISTS ${SCOPED} CASCADE`);
      await sql.query(`CREATE SCHEMA ${SCOPED}`);
      try {
        await sql.query(
          `CREATE TABLE ${SCOPED}.${PARTED} (id text NOT NULL, day date NOT NULL) ` +
            'PARTITION BY RANGE (day)',
        );
        // The entity: an empty partitioned child on the search path, under the scoped parent.
        // In the fixture's own schema by name, where boot resolves it: never the scoped one.
        const [schema] = await sql.query('SELECT quote_ident(current_schema())');
        await sql.query(
          `CREATE TABLE ${schema?.[0]}.${PARTED}_mid PARTITION OF ${SCOPED}.${PARTED} ` +
            "FOR VALUES FROM ('2026-01-01') TO ('2028-01-01') PARTITION BY RANGE (day)",
        );
        await sql.query(
          `CREATE PUBLICATION ${PUBLICATION} FOR TABLES IN SCHEMA ${SCOPED} ` +
            "WITH (publish = 'insert')",
        );
        await sql.query(`ALTER PUBLICATION ${PUBLICATION} ADD TABLE ${POSTS}`);
        await boot([POSTS, `${PARTED}_mid`]);
        expect(await explicitMembers()).toEqual([POSTS]);
      } finally {
        await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
        await sql.query(`DROP SCHEMA IF EXISTS ${SCOPED} CASCADE`);
      }
    },
  );

  test('a published table in a schema the role cannot use does not abort the read', async () => {
    await sql.query(`DROP SCHEMA IF EXISTS ${SCOPED} CASCADE`);
    await sql.query(`DROP ROLE IF EXISTS ${OUTSIDER}`);
    await sql.query(`CREATE ROLE ${OUTSIDER} LOGIN REPLICATION PASSWORD 'outsider'`);
    await sql.query(`CREATE SCHEMA ${SCOPED}`);
    try {
      // No USAGE for anyone but its owner, whatever the default privileges grant.
      await sql.query(`REVOKE ALL ON SCHEMA ${SCOPED} FROM PUBLIC`);
      const [usage] = await sql.query(
        `SELECT has_schema_privilege('${OUTSIDER}', '${SCOPED}', 'USAGE')`,
      );
      expect(usage?.[0]).toBe('f');
      await sql.query(`CREATE TABLE ${SCOPED}.hidden (id text PRIMARY KEY)`);
      await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${SCOPED}.hidden`);
      await sql.query(`GRANT SELECT ON ${POSTS} TO ${OUTSIDER}`);
      const target = new URL(url ?? '');
      target.username = OUTSIDER;
      target.password = 'outsider';
      const feed = feedFor(SLOTS[3], [POSTS], target.toString());
      try {
        await feed.start({ onChange: () => undefined });
      } finally {
        await feed.stop();
      }
      expect(await explicitMembers()).toEqual([POSTS, `${SCOPED}.hidden`]);
    } finally {
      await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
      await sql.query(`DROP SCHEMA IF EXISTS ${SCOPED} CASCADE`);
    }
  });

  test('via the partition root, a partition under a published table is refused', async () => {
    await partitioned([]);
    await sql.query(
      `CREATE TABLE ${PARTED}_mid PARTITION OF ${PARTED} ` +
        "FOR VALUES FROM ('2026-01-01') TO ('2028-01-01') PARTITION BY RANGE (day)",
    );
    await sql.query(
      `CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED} ` +
        'WITH (publish_via_partition_root = true)',
    );
    const failure = await boot([POSTS, `${PARTED}_mid`]).then(
      () => expect.unreachable('a partition the stream names by its root read as published'),
      (error: unknown) => error,
    );
    expect((failure as { code?: string }).code).toBe('X_REPLICATION_FAILED');
    expect((failure as { fix?: string }).fix).toStartWith(
      `ALTER PUBLICATION ${PUBLICATION} SET (publish_via_partition_root = false);`,
    );
    // The root itself is what the stream names, and is complete as published.
    await boot([POSTS, PARTED]);
    expect(await explicitMembers()).toEqual([PARTED, POSTS]);
  });

  test('via the partition root, adding a parent that would rename an entity is refused', async () => {
    await partitioned([2026]);
    await sql.query(
      `CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}_2026 ` +
        'WITH (publish_via_partition_root = true)',
    );
    const failure = await boot([POSTS, PARTED, `${PARTED}_2026`]).then(
      () => expect.unreachable('a parent was added over a partition the stream names'),
      (error: unknown) => error,
    );
    expect((failure as { code?: string }).code).toBe('X_REPLICATION_FAILED');
    // Refused before the ALTER: the publication is as it was.
    expect(await explicitMembers()).toEqual([`${PARTED}_2026`, POSTS]);
  });

  test('every current partition named but not the table: the table is added', async () => {
    await partitioned([2026, 2027]);
    await sql.query(
      `CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}_2026, ${PARTED}_2027`,
    );
    await boot([POSTS, PARTED]);
    expect(await explicitMembers()).toEqual([PARTED, `${PARTED}_2026`, `${PARTED}_2027`, POSTS]);
  });

  test('one partition published of two: the partitioned table itself is added', async () => {
    await partitioned([2026, 2027]);
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS}, ${PARTED}_2026`);
    await boot([POSTS, PARTED]);
    expect(await explicitMembers()).toEqual([PARTED, `${PARTED}_2026`, POSTS]);
  });

  test('a role owning none of the tables is refused with the statement to run', async () => {
    await sql.query(`CREATE ROLE ${OUTSIDER} LOGIN REPLICATION PASSWORD 'outsider'`);
    const target = new URL(url ?? '');
    target.username = OUTSIDER;
    target.password = 'outsider';
    const feed = feedFor(SLOTS[2], [POSTS], target.toString());
    const failure = await feed.start({ onChange: () => undefined }).then(
      () => expect.unreachable('a role owning nothing created the publication'),
      (error: unknown) => error,
    );
    await feed.stop();
    expect((failure as { code?: string }).code).toBe('X_REPLICATION_FAILED');
    expect((failure as { fix?: string }).fix).toStartWith(
      `CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${POSTS};`,
    );
    expect(await members()).toEqual([]);
  });
});
