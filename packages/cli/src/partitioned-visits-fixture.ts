// TEST-ONLY. An app's one migration over a monthly `visits` table, as `x db gen` writes it for an
// entity with `partitionBy`: this month's partition and the next one's, made the day it is applied.

// why: Bun ships no path joiner.
import { join } from 'node:path';
import { type ColumnDescriptionLike, type DbClient, generateMigration, raw } from '@ultimat3/db';
import { MIGRATIONS_DIR } from './migrations';

const column = (name: string, kind: string): ColumnDescriptionLike => ({
  property: name,
  column: name,
  kind,
  notNull: true,
  primaryKey: true,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
});

/** `note` is the text a caller whose cache goes by the migrations tells its own app by. */
export async function writeVisits(root: string, note = 'visits'): Promise<void> {
  const { id, up, snapshot } = generateMigration({
    entities: [
      {
        name: 'Visit',
        table: 'visits',
        primaryKey: ['id', 'at'],
        columns: [column('id', 'uuid'), column('at', 'timestamptz')],
        indexes: [],
        partition: { column: 'at', interval: 'month', ahead: 1 },
      },
    ],
    name: 'visits',
    now: new Date('2026-11-01T00:00:00.000Z'),
  });
  await Bun.write(join(root, MIGRATIONS_DIR, `${id}.sql`), `-- ${note}\n${up}`);
  await Bun.write(join(root, MIGRATIONS_DIR, `${id}.snapshot.json`), JSON.stringify(snapshot));
}

/** The partitions of `visits` in `client`'s database, by name. */
export const visitsPartitions = async (client: DbClient): Promise<readonly string[]> =>
  (
    await client.query<{ name: string }>(
      raw(`select c.relname::text as name from pg_inherits h join pg_class c on c.oid = h.inhrelid
           where h.inhparent = 'visits'::regclass order by 1`),
    )
  ).map((row) => row.name);
