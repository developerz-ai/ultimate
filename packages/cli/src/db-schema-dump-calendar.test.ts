// The commands over an app with `partitionBy`, across a New Year: the dump `x db gen` wrote on 31
// December is what the `drift` step finds on 1 January and in spring, the next `x db gen` rewrites
// nothing, and `x db migrate` has nothing to say of a database migrated in another month. Replays on
// the real embedded database, whose clock is the test's frozen one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { unexpectedObjects } from '@ultimat3/db/schema-dump';
import { tempTree, withFrozenClock } from '@ultimat3/testing';
import { readSchemaDump, replaySchema, SCHEMA_DUMP_DIR } from './db-schema-dump';
import { refreshSchemaDump } from './db-schema-refresh';
import { readMigrations } from './migrations';
import { writeVisits } from './partitioned-visits-fixture';
import { checkSchemaDump } from './schema-dump-drift';

// Framework DDL, a replay and a reload, each twice or more. A hang detector.
const REPLAY_MS = 120_000;
const NEW_YEARS_EVE = '2026-12-31T23:59:59.000Z';
const LATER = ['2027-01-01T00:00:00.000Z', '2027-05-09T12:00:00.000Z'];

describe('the schema dump across a New Year', () => {
  const tree = tempTree('x-dump-calendar-');
  const root = tree.path;

  beforeAll(async () => {
    await writeVisits(root);
    const first = await withFrozenClock(NEW_YEARS_EVE, () => refreshSchemaDump(root, {}));
    expect([first.status, first.finding]).toEqual(['written', undefined]);
  }, REPLAY_MS);
  afterAll(() => tree.dispose());

  test('it names the table and the call that makes its partitions, and no month', async () => {
    const files = await readSchemaDump(root);
    expect(files.filter((file) => /visits_p\d/.test(file.content))).toEqual([]);
    expect(files.map((file) => file.path).filter((path) => !path.startsWith('framework/'))).toEqual(
      [
        '04_tables/visits.sql',
        '08_functions/ultimate_maintain_partitions.sql',
        '11_partitions/visits.sql',
      ],
    );
  });

  test.each(LATER)(
    'on %s the drift step finds nothing and x db gen rewrites nothing',
    async (day) => {
      await withFrozenClock(day, async () => {
        expect(await checkSchemaDump(root, {})).toEqual([]);
        const again = await refreshSchemaDump(root, {});
        expect([again.status, again.written, again.removed]).toEqual(['unchanged', [], []]);
      });
    },
    REPLAY_MS,
  );

  test(
    'a dump of an earlier release: the drift step names both files, and x db gen writes both',
    async () => {
      const at = (path: string): string => `${SCHEMA_DUMP_DIR}/${path}`;
      const [table, call] = ['04_tables/visits.sql', '11_partitions/visits.sql'];
      const held = (path: string) => Bun.file(join(root, at(path))).text();
      const now = [await held(table), await held(call)];
      await Bun.write(
        join(root, at(table)),
        `${now[0]}\ncreate table "visits_p20261201" partition of "visits" FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');\n`,
      );
      await Bun.file(join(root, at(call))).delete();
      expect((await checkSchemaDump(root, {})).map((finding) => [finding.at, finding.fix])).toEqual(
        [
          [at(table), 'x db gen'],
          [at(call), 'x db gen'],
        ],
      );
      expect((await refreshSchemaDump(root, {})).written).toEqual([at(table), at(call)]);
      expect([await held(table), await held(call)]).toEqual(now);
    },
    REPLAY_MS,
  );

  test(
    'x db migrate finds no object in a database of December that a replay in May lacks',
    async () => {
      const migrations = await readMigrations(root);
      const replayOn = (day: string) => withFrozenClock(day, () => replaySchema(migrations));
      const { catalog: december } = await replayOn(NEW_YEARS_EVE);
      const { catalog: may } = await replayOn('2027-05-09T12:00:00.000Z');
      const held = [december, may].map((catalog) =>
        catalog.tables.map((table) => table.name).filter((name) => name.startsWith('visits_p')),
      );
      expect(held).toEqual([
        ['visits_p20261201', 'visits_p20270101'],
        ['visits_p20270501', 'visits_p20270601'],
      ]);
      expect(unexpectedObjects(december, may)).toEqual([]);
    },
    REPLAY_MS,
  );
});
