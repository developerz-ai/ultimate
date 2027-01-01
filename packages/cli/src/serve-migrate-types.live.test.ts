// Generated entity types must survive the rollback-only comparison with real catalog spellings.
// Start docker/docker-compose.test.yml postgres and export TEST_DATABASE_URL.
import { describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import {
  assertNoSchemaDrift,
  checkDrift,
  generateMigration,
  migrate,
  postgresClient,
} from '@ultimat3/db';
import { matrix } from '../../entity/src/column-matrix-fixture';
import { COLUMN_KINDS } from '../../entity/src/types';

const url = Bun.env['TEST_DATABASE_URL'];

describe.skipIf(!url)('live · rollback catalog type compatibility', () => {
  test('every generated entity column type agrees with its catalog spelling', async () => {
    const database = probeDatabaseName('x_rollback_types');
    const own = new URL(url ?? 'postgres://unset');
    own.pathname = `/${database}`;
    const admin = new Bun.SQL(url ?? '', { max: 1 });
    const client = postgresClient({ url: own.href, role: 'migrate', profile: { max: 1 } });
    try {
      await admin.unsafe(`create database ${database}`);
      const entity = matrix.$describe();
      // Descriptions expand money into bigint and char, and render arrays as SQL type strings.
      const kinds = new Set(Object.values(matrix.$columns).map((column) => column.$meta.kind));
      expect(COLUMN_KINDS.filter((kind) => kind !== 'char' && !kinds.has(kind))).toEqual([]);
      expect(entity.columns.some((column) => column.kind === 'char')).toBe(true);
      const base = {
        ...generateMigration({
          entities: [entity],
          name: 'all column types',
          now: new Date('2027-01-01T00:00:00Z'),
        }),
        name: 'all column types',
      };
      const ahead = {
        id: '20270101000001_add_note',
        name: 'add note',
        up: 'alter table column_matrix_rows add column rollback_note text',
        down: 'alter table column_matrix_rows drop column rollback_note',
      };
      await migrate({ client, migrations: [base, ahead], appVersion: '2.0.0' });
      const rollback = await migrate({ client, migrations: [base], appVersion: '1.0.0' });
      expect(rollback.ahead).toEqual([ahead.id]);
      const report = await checkDrift({ client, migrations: [base], releaseRollback: true });
      expect(report).toEqual({ ok: true, differences: [] });
      expect(() => assertNoSchemaDrift(report)).not.toThrow();
    } finally {
      await client.close();
      try {
        await admin.unsafe(`drop database if exists ${database} with (force)`);
      } finally {
        await admin.end();
      }
    }
  }, 30_000);
});
