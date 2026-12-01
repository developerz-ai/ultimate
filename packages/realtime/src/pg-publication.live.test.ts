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
//     bun test ./packages/realtime/src/pg-publication.live.test.ts \
//     ./packages/realtime/src/pg-publication-unpublishable.live.test.ts

import { describe, expect, test } from 'bun:test';
import {
  feedFor,
  OPERATOR_TABLE,
  OUTSIDER,
  PARTED,
  POSTS,
  PUBLICATION,
  ready,
  SCOPED,
  SLOTS,
  schemaPublications,
  USERS,
  url,
  useLiveDatabase,
} from './pg-publication-fixture.live.test';

describe.skipIf(!ready)('live · the replicator ensures its publication', () => {
  const { sql, members, partitioned, explicitMembers, boot } = useLiveDatabase();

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
