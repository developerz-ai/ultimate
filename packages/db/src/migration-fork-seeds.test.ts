// The chains the fork check is measured with on Postgres (`migration-fork-oracle.live.test.ts`) are worth
// what their generator is: a seed that failed has to fail again, and every kind of DDL has to come up.

import { describe, expect, test } from 'bun:test';
import { randomOf, type Standing, statementFor } from './migration-fork-seeds-fixture';
import { statementsOf } from './statement-split';

const relation = (
  kind: Standing['kind'],
  at: string,
  columns: readonly string[] = ['id'],
  constraints: readonly string[] = [],
): Standing => {
  const [schema = '', name = ''] = at.split('.');
  return { schema, name, kind, columns, constraints };
};
const STANDING = [
  relation('r', 'public.posts', ['id', 'slug', 'Kind'], ['posts_pkey', 'c']),
  relation('r', 'app.notes'),
  relation('i', 'public.i', []),
  relation('v', 'public.v'),
  relation('m', 'app.w'),
];
const SEEDS = Array.from({ length: 1_500 }, (_, at) => at + 1);

/** Five statements of one seed, as a chain takes them one after another. */
const drawn = (seed: number, isBase: boolean): readonly string[] => {
  const random = randomOf(seed);
  return Array.from({ length: 5 }, () => statementFor(random, STANDING, isBase));
};

describe('the statements of a seed', () => {
  test('are the same each time, and those of another seed are others', () => {
    for (const seed of SEEDS.slice(0, 100)) {
      expect(drawn(seed, true)).toEqual(drawn(seed, true));
      expect(drawn(seed, true)).not.toEqual(drawn(seed + 1, true));
    }
  });

  test('hold every kind of change a migration makes to what the fork check follows', () => {
    const all = SEEDS.flatMap((seed) => drawn(seed, seed % 2 === 0));
    for (const kind of [
      /^create table if not exists /,
      /^create (?:unique )?index on /,
      /^create (?:unique )?index "?\w+"? on /,
      /^create materialized view if not exists /,
      /^create view /,
      /^drop (?:table|index|view|materialized view) if exists /,
      /^drop (?:table|index|view|materialized view) (?!if )/,
      /^alter table .* rename to /,
      /^alter table .* rename constraint /,
      /^alter table .* rename (?:column )?"?\w+"? to /,
      /^alter table .* add column if not exists /,
      /^alter table .* add constraint .* primary key /,
      /^alter table .* drop constraint .*, add column /,
      /^alter (?:index|view|materialized view) .* rename to /,
    ]) {
      expect([kind.source, all.some((statement) => kind.test(statement))]).toEqual([
        kind.source,
        true,
      ]);
    }
    for (const statement of all) expect(statementsOf(`${statement};`)).toHaveLength(1);
  });

  // Of two that Postgres names itself the second is `…_key1`, and no sidecar of either branch says so.
  test('name every constraint in a branch, and leave some without a name in the base', () => {
    const unnamed =
      /(?: text| add|,) (?:unique|primary key|check) ?\(?|\(id text (?:unique|primary key|check)/;
    const some = (isBase: boolean) =>
      SEEDS.flatMap((seed) => drawn(seed, isBase)).filter((statement) => unnamed.test(statement));
    expect(some(false)).toEqual([]);
    expect(some(true).length).toBeGreaterThan(20);
  });

  test('begin with a table where there is none', () => {
    const indexAlone = [relation('i', 'public.i', [])];
    for (const seed of SEEDS.slice(0, 50)) {
      expect(statementFor(randomOf(seed), indexAlone, false)).toStartWith('create table ');
    }
  });
});
