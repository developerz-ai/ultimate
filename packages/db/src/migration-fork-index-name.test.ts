// The name Postgres gives an unnamed index build in the fork detector: the first free candidate
// among every relation of its schema (tables, indexes, views, and what the same `up` built before
// it), each truncated as `makeObjectName` does. Hand-built sidecars and real SQL text.

import { describe, expect, test } from 'bun:test';
import type { SchemaDescription, TableDescription } from './introspect';
import { migrationFork } from './migration-fork';
import type { Migration } from './migration-ledger';

const table = (name: string, indexes: readonly string[] = []): TableDescription => ({
  schema: 'public',
  name,
  columns: [{ name: 'id', dataType: 'text', nullable: true, default: null, position: 1 }],
  primaryKey: [],
  indexes: indexes.map((index) => ({
    name: index,
    columns: ['id'],
    unique: false,
    primary: false,
    where: null,
    order: null,
  })),
  foreignKeys: [],
});

const step = (id: string, up: string, snapshot: SchemaDescription): Migration => ({
  id,
  name: id,
  up,
  down: '',
  snapshot,
});

/** `1_a` holds `indexes`, `2_drop` drops `dropped`, `3_on` runs `up` and records `indexes` again. */
const rebuilt = (
  tableName: string,
  indexes: readonly string[],
  dropped: string,
  up: string,
  views: SchemaDescription['views'] = undefined,
) => {
  const at = (names: readonly string[]): SchemaDescription => ({
    tables: [table(tableName, names)],
    ...(views === undefined ? {} : { views }),
  });
  return migrationFork([
    step('1_a', `create table "${tableName}" (id text);`, at(indexes)),
    step('2_drop', `drop index "${dropped}";`, at(indexes.filter((name) => name !== dropped))),
    step('3_on', up, at(indexes)),
  ]);
};

describe('migrationFork: an unnamed build skips every relation of its schema', () => {
  // The view holds `base_id_idx`, so Postgres names the build `base_id_idx1`: the one dropped.
  test('a view holding the generated name pushes the build to the next suffix', () => {
    const view = { name: 'base_id_idx', create: ['create view base_id_idx as select 1;'] };
    expect(
      rebuilt('base', ['base_id_idx1'], 'base_id_idx1', 'create index on base (id);', [view]),
    ).toBeUndefined();
  });

  // The named build reserves `base_id_idx` before the unnamed one is named: it is `base_id_idx1`.
  test('a build earlier in the same file reserves its name', () => {
    expect(
      rebuilt(
        'base',
        ['base_id_idx', 'base_id_idx1'],
        'base_id_idx1',
        'drop index base_id_idx; create index base_id_idx on base (id); create index on base (id);',
      ),
    ).toBeUndefined();
  });
});

describe('migrationFork: a generated name past 63 bytes is truncated as Postgres does', () => {
  const long = 'a'.repeat(60);
  // `x` and 30 two-byte letters: 61 bytes, clipped to 55 so no letter is cut in half.
  const wide = `x${'é'.repeat(30)}`;

  test.each([
    [long, `${'a'.repeat(56)}_id_idx`, `${'a'.repeat(55)}_id_idx1`],
    [wide, `x${'é'.repeat(27)}_id_idx`, `x${'é'.repeat(27)}_id_idx1`],
  ])('an unnamed build on %s takes the truncated free suffix', (name, first, second) => {
    expect(
      rebuilt(name, [first, second], second, `create index on "${name}" (id);`),
    ).toBeUndefined();
  });

  test('the truncated first candidate, when free, is the build', () => {
    const first = `${'a'.repeat(56)}_id_idx`;
    expect(rebuilt(long, [first], first, `create index on "${long}" (id);`)).toBeUndefined();
  });
});
