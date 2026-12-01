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

  // `base_id_idx` stays, so Postgres names the build `base_id_idx1`: the one `2_drop` removed.
  test('an unnamed build takes the first free suffix of its generated name', () => {
    expect(
      migrationFork([
        step(
          '1_a',
          'create table base (id text);',
          schema(table('base', ['base_id_idx', 'base_id_idx1'])),
        ),
        step('2_drop', 'drop index base_id_idx1;', schema(table('base', ['base_id_idx']))),
        step(
          '3_on',
          'create index on base (id);',
          schema(table('base', ['base_id_idx', 'base_id_idx1'])),
        ),
      ]),
    ).toBeUndefined();
  });

  // Postgres refuses a qualified index name: the build is in the schema of the table after `on`.
  test('a named build takes its schema from its table', () => {
    expect(
      migrationFork([
        step('1_a', 'create table base (id text);', schema(table('base', ['idx']))),
        step(
          '2_again',
          'drop index public.idx; create index idx on public.base (id);',
          schema(table('base', ['idx'])),
        ),
        step('3_c', 'create table c (id text);', schema(table('base', ['idx']), table('c'))),
      ]),
    ).toBeUndefined();
  });

  test("a rename builds its new name in the old one's schema", () => {
    expect(
      migrationFork([
        step('1_a', 'create table base (id text);', schema(table('base', ['a', 'b']))),
        step('2_drop', 'drop index b;', schema(table('base', ['a']))),
        step('3_rename', 'alter index if exists a rename to b;', schema(table('base', ['b']))),
        step('4_c', 'create table c (id text);', schema(table('base', ['b']), table('c'))),
      ]),
    ).toBeUndefined();
  });

  // `a` is absent, so `alter index if exists` does nothing: the drop of `b` stands.
  test('a rename of an index the chain does not hold builds nothing', () => {
    const fork = migrationFork([
      step('1_a', 'create table base (id text);', schema(table('base', ['b']))),
      step('2_drop', 'drop index public.b;', schema(table('base'))),
      step('3_rename', 'alter index if exists public.a rename to b;', schema(table('base', ['b']))),
    ]);
    expect(fork?.staleIndexes).toEqual([{ table: 'base', name: 'b', droppedBy: '2_drop' }]);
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

describe('migrationFork: an unqualified drop reaches one schema', () => {
  // The default `search_path` reads `public` first, so `drop index idx` dropped `public.idx` only.
  test('a name public holds is dropped from public', () => {
    const fork = migrationFork([
      step(
        '1_a',
        'create table a (id text);',
        schema(table('a', ['idx']), table('b', ['idx'], 'audit')),
      ),
      step('2_left', 'drop index idx;', schema(table('a'), table('b', ['idx'], 'audit'))),
      step(
        '3_right',
        'create table c (id text);',
        schema(table('a', ['idx']), table('b', ['idx'], 'audit'), table('c')),
      ),
    ]);
    expect(fork?.staleIndexes).toEqual([{ table: 'a', name: 'idx', droppedBy: '2_left' }]);
    expect(indexesOf(fork?.merged, 'b')).toEqual(['idx']);
  });

  // Two schemas besides public hold `idx`: the dropping migration's own sidecar names the one that lost it.
  test("a name two other schemas hold is resolved by the drop's own sidecar", () => {
    const fork = migrationFork([
      step(
        '1_a',
        'create table b (id text);',
        schema(table('b', ['idx'], 'audit'), table('d', ['idx'], 'billing')),
      ),
      step(
        '2_left',
        'drop index idx;',
        schema(table('b', [], 'audit'), table('d', ['idx'], 'billing')),
      ),
      step(
        '3_right',
        'create table c (id text);',
        schema(table('b', ['idx'], 'audit'), table('d', ['idx'], 'billing'), table('c')),
      ),
    ]);
    expect(fork?.staleIndexes).toEqual([{ table: 'b', name: 'idx', droppedBy: '2_left' }]);
    expect(indexesOf(fork?.merged, 'b')).toEqual([]);
    expect(indexesOf(fork?.merged, 'd')).toEqual(['idx']);
  });

  // Its sidecar still records both (a concurrent follow-up rebuilt one): unknown, so neither is stale.
  test('a drop its own sidecar cannot resolve marks neither', () => {
    expect(
      migrationFork([
        step(
          '1_a',
          'create table b (id text);',
          schema(table('b', ['idx'], 'audit'), table('d', ['idx'], 'billing')),
        ),
        step(
          '2_left',
          'drop index idx;',
          schema(table('b', ['idx'], 'audit'), table('d', ['idx'], 'billing')),
        ),
        step(
          '3_right',
          'create table c (id text);',
          schema(table('b', ['idx'], 'audit'), table('d', ['idx'], 'billing'), table('c')),
        ),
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

describe('migrationFork: a bare-name drop no sidecar can place', () => {
  // `3_drop` branched before `2_billing`: its sidecar records neither `idx`, so the drop could mean
  // audit's or billing's. A merge would keep audit's; the fork refuses until the drop names it.
  test('is unresolved, and the merge is refused with the schema to write', () => {
    const fork = migrationFork([
      step('1_a', 'create table events (id text);', schema(table('events', ['idx'], 'audit'))),
      step(
        '2_billing',
        'create table ledger (id text); create index idx on ledger (id);',
        schema(table('events', ['idx'], 'audit'), table('ledger', ['idx'], 'billing')),
      ),
      step('3_drop', 'drop index idx;', schema(table('events', [], 'audit'))),
    ]);
    expect(fork?.unresolvedIndexes).toEqual([{ name: 'idx', by: '3_drop' }]);
    if (fork === undefined) return expect.unreachable('the chain forks');
    const { cause, fix } = migrationForked(fork);
    expect(cause).toContain('3_drop drops index "idx" by its bare name');
    expect(fix).toContain('drop index <schema>.<name>');
  });

  test('a qualified drop is placed, and nothing is unresolved', () => {
    const fork = migrationFork([
      step('1_a', 'create table events (id text);', schema(table('events', ['idx'], 'audit'))),
      step(
        '2_billing',
        'create table ledger (id text); create index idx on ledger (id);',
        schema(table('events', ['idx'], 'audit'), table('ledger', ['idx'], 'billing')),
      ),
      step('3_drop', 'drop index audit.idx;', schema(table('events', [], 'audit'))),
    ]);
    expect(fork?.unresolvedIndexes).toBeUndefined();
    expect(fork?.lost.map((entry) => entry.name)).toEqual(['ledger']);
  });
});

describe('migrationFork: an applied bare-name drop, placed by its sidecar', () => {
  // Its SQL is applied and checksummed, so the place is its sidecar: recording billing's `idx`
  // there says the drop took audit's.
  test('a sidecar that keeps the other schema’s index resolves the drop', () => {
    const fork = migrationFork([
      step('1_a', 'create table events (id text);', schema(table('events', ['idx'], 'audit'))),
      step(
        '2_billing',
        'create table ledger (id text); create index idx on ledger (id);',
        schema(table('events', ['idx'], 'audit'), table('ledger', ['idx'], 'billing')),
      ),
      step(
        '3_drop',
        'drop index idx;',
        schema(table('events', [], 'audit'), table('ledger', ['idx'], 'billing')),
      ),
    ]);
    // Placed, the chain agrees with itself: nothing is left to merge.
    expect(fork).toBeUndefined();
  });

  test('the refusal says how to place it without touching applied SQL', () => {
    const fork = migrationFork([
      step('1_a', 'create table events (id text);', schema(table('events', ['idx'], 'audit'))),
      step(
        '2_billing',
        'create table ledger (id text); create index idx on ledger (id);',
        schema(table('events', ['idx'], 'audit'), table('ledger', ['idx'], 'billing')),
      ),
      step('3_drop', 'drop index idx;', schema(table('events', [], 'audit'))),
    ]);
    if (fork === undefined) return expect.unreachable('the chain forks');
    const { fix } = migrationForked(fork);
    expect(fix).toStartWith('x db status --json');
    expect(fix).toContain('.snapshot.json, which no checksum covers');
  });
});
