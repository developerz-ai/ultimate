// Rollback compares snapshot spellings with catalog types without losing their modifiers.
import { expect, test } from 'bun:test';
import { checkDrift } from './drift';
import { recordingClient } from './fake';

async function compareTypes(expected: string, held: string) {
  const client = recordingClient()
    .on('from x_migrations', { rows: [{ id: '0001_types' }] })
    .on('is_identity', { rows: [] })
    .on('information_schema.columns', {
      rows: [
        {
          table_name: 'records',
          column_name: 'value',
          data_type: held,
          is_nullable: 'YES',
          column_default: null,
          ordinal_position: 1,
        },
      ],
    });
  return checkDrift({
    client,
    releaseRollback: true,
    migrations: [
      {
        id: '0001_types',
        name: 'types',
        up: '',
        down: '',
        snapshot: {
          tables: [
            {
              schema: 'public',
              name: 'records',
              primaryKey: [],
              indexes: [],
              foreignKeys: [],
              columns: [
                { name: 'value', dataType: expected, nullable: true, default: null, position: 1 },
              ],
            },
          ],
        },
      },
    ],
  });
}

const equivalent = [
  ['int2', 'smallint'],
  ['int4', 'integer'],
  ['int8', 'bigint'],
  ['bool', 'boolean'],
  ['timestamptz', 'timestamp with time zone'],
  ['timestamp(3) with time zone', 'timestamptz(3)'],
  ['timestamp(6) without time zone', 'timestamp(6)'],
  ['time(2) with time zone', 'timetz(2)'],
  ['varchar(40)', 'character varying(40)'],
  ['char', 'character(1)'],
  ['char(3)', 'character(3)'],
  ['float(24)', 'real'],
  ['float(25)', 'double precision'],
  ['float', 'float8'],
  ['float4', 'real'],
  ['decimal(18, 8)', 'numeric(18,8)'],
  ['int4[][]', 'integer[]'],
  ['varchar(40) []', 'character varying(40)[]'],
  ['timestamp (3) with time zone []', 'timestamptz(3)[]'],
] as const;

test.each(equivalent)('rollback accepts %s as %s', async (snapshot, catalog) => {
  expect(await compareTypes(snapshot, catalog)).toEqual({ ok: true, differences: [] });
});

test.each([
  ['varchar(40)', 'character varying(41)'],
  ['char(3)', 'character(4)'],
  ['numeric(18,8)', 'numeric(18,7)'],
  ['timestamptz(3)', 'timestamp(6) with time zone'],
  ['float(24)', 'double precision'],
  ['int4[]', 'integer'],
  ['"int4"', 'integer'],
  ['custom.int4', 'integer'],
])('rollback refuses %s as %s', async (snapshot, catalog) => {
  const report = await compareTypes(snapshot, catalog);
  expect(report.ok).toBe(false);
  expect(report.differences.map(({ kind }) => kind)).toEqual(['changed-column']);
});
