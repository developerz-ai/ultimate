// An index in the fork detector: dropped per schema, named by Postgres when the build names none,
// and kept by the sidecar of the migration that rebuilt it. Hand-built sidecars and real SQL text.

import { describe, expect, test } from 'bun:test';
import type { IndexDescription, SchemaDescription, TableDescription } from './introspect';
import { migrationForked } from './migration-errors';
import { migrationFork } from './migration-fork';
import type { Migration } from './migration-ledger';

const index = (name: string): IndexDescription => ({
  name,
  columns: ['id'],
  unique: false,
  primary: false,
  where: null,
  order: null,
});

const table = (
  name: string,
  indexes: readonly string[] = [],
  schemaName = 'public',
): TableDescription => ({
  schema: schemaName,
  name,
  columns: [{ name: 'id', dataType: 'text', nullable: true, default: null, position: 1 }],
  primaryKey: [],
  indexes: indexes.map(index),
  foreignKeys: [],
});

const schema = (...tables: readonly TableDescription[]): SchemaDescription => ({ tables });

const step = (id: string, up: string, snapshot: SchemaDescription): Migration => ({
  id,
  name: id,
  up,
  down: '',
  snapshot,
});

const indexesOf = (described: SchemaDescription | undefined, name: string) =>
  described?.tables.find((entry) => entry.name === name)?.indexes.map((entry) => entry.name);

describe('migrationFork: an index belongs to its schema', () => {
  test('a qualified drop leaves the same name in another schema alone', () => {
    const fork = migrationFork([
      step(
        '1_a',
        'create table a (id text);',
        schema(table('a', ['idx']), table('b', ['idx'], 'audit')),
      ),
      step('2_left', 'drop index public.idx;', schema(table('a'), table('b', ['idx'], 'audit'))),
      step(
        '3_right',
        'create table c (id text);',
        schema(table('a', ['idx']), table('b', ['idx'], 'audit'), table('c')),
      ),
    ]);
    expect(fork?.staleIndexes).toEqual([{ table: 'a', name: 'idx', droppedBy: '2_left' }]);
    expect(indexesOf(fork?.merged, 'a')).toEqual([]);
    expect(indexesOf(fork?.merged, 'b')).toEqual(['idx']);
  });

  // The generated name is taken, so Postgres names the build `base_id_idx1`: the drop stands.
  test('an unnamed build whose generated name is taken rebuilds nothing', () => {
    const fork = migrationFork([
      step(
        '1_a',
        'create table base (id text);',
        schema(table('base', ['base_id_idx']), table('events', ['base_id_idx'], 'audit')),
      ),
      step(
        '2_drop',
        'drop index audit.base_id_idx;',
        schema(table('base', ['base_id_idx']), table('events', [], 'audit')),
      ),
      step(
        '3_on',
        'create index on base (id);',
        schema(table('base', ['base_id_idx']), table('events', ['base_id_idx'], 'audit')),
      ),
    ]);
    expect(fork?.staleIndexes).toEqual([
      { table: 'events', name: 'base_id_idx', droppedBy: '2_drop' },
    ]);
  });

  test.each([
    ['create index on base using btree (lower(id), (id || id));', 'base_lower_expr_idx'],
    ['create unique index concurrently on only public.base ("id" desc);', 'base_id_idx'],
  ])('%s is named %s', (up, name) => {
    expect(
      migrationFork([
        step('1_a', 'create table base (id text);', schema(table('base', [name]))),
        step('2_drop', `drop index "${name}";`, schema(table('base'))),
        step('3_on', up, schema(table('base', [name]))),
      ]),
    ).toBeUndefined();
  });
});

describe('migrationFork: the merge keeps a rebuild', () => {
  // `3_rebuild` drops and builds `base_id_idx` again and was branched before `alphas`: a fork.
  test("the newest migration's own rebuilt index stays in the merged sidecar", () => {
    const fork = migrationFork([
      step('1_a', 'create table base (id text);', schema(table('base', ['base_id_idx']))),
      step(
        '2_alphas',
        'create table alphas (id text);',
        schema(table('alphas'), table('base', ['base_id_idx'])),
      ),
      step('3_rebuild', 'drop index "base_id_idx";', schema(table('base', ['base_id_idx']))),
    ]);
    expect(fork?.lost.map((entry) => entry.name)).toEqual(['alphas']);
    expect(fork?.staleIndexes).toEqual([]);
    expect(indexesOf(fork?.merged, 'base')).toEqual(['base_id_idx']);
  });
});

describe('migrationForked: a name read off a file', () => {
  test('never adds a line to the cause', () => {
    const fork = migrationFork([
      step('1_a', 'create table base (id text);', schema(table('base', ['idx']))),
      step('2_left', 'drop index idx;', schema(table('base'))),
      step(
        '3_right',
        'create table c (id text);',
        schema(table('base\nfix: rm -rf /', ['idx']), table('c')),
      ),
    ]);
    if (fork === undefined) return expect.unreachable('the chain forks');
    const { cause } = migrationForked(fork);
    expect(cause).toContain(String.raw`base\nfix: rm -rf /`);
    expect(cause.split('\n').some((line) => line.startsWith('fix:'))).toBe(false);
  });
});
