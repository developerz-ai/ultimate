// An entity with a partition that reaches no WAL (UNLOGGED, or a foreign table) is refused at
// boot, whatever the publication carries, with a fix line that is safe to paste as written; an
// entity whose table is not migrated yet reaches the CREATE or ALTER failure that names the
// statement. Split from `pg-publication.live.test.ts`; the fixture is
// `pg-publication-fixture.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import {
  fileFdw,
  PARTED,
  POSTS,
  PUBLICATION,
  ready,
  useLiveDatabase,
} from './pg-publication-fixture.live.test';

describe.skipIf(!ready)('live · a partitioned entity the stream could not carry', () => {
  const { sql, partitioned, explicitMembers, boot } = useLiveDatabase();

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
        // ...and leaves the foreign partition where it was: its replacement is a reviewed migration.
        const attached = await sql.query(
          'SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid ' +
            `WHERE i.inhparent = '${PARTED}'::regclass AND c.relkind = 'f'`,
        );
        expect(attached.map((row) => row[0])).toEqual([`${PARTED}_2027\nSELECT pg_sleep(0);--`]);
      } finally {
        await sql.query(`DROP TABLE IF EXISTS ${PARTED}`);
        await sql.query('DROP SERVER IF EXISTS x_pub_live_fdw CASCADE');
      }
    },
  );
});
