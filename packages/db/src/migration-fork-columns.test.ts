// What a merge of two branches keeps of a column one of them renamed or dropped: whatever hung off it
// in the other branch's sidecar follows it, as Postgres did when the migration ran.

import { describe, expect, test } from 'bun:test';
import type { ColumnDescription, SchemaDescription, TableDescription } from './introspect';
import { migrationFork } from './migration-fork';
import type { Migration } from './migration-ledger';

const column = (name: string, position = 1): ColumnDescription => ({
  name,
  dataType: 'text',
  nullable: true,
  default: null,
  position,
});

const table = (name: string, extra: Partial<TableDescription> = {}): TableDescription => ({
  schema: 'public',
  name,
  columns: [column('id')],
  primaryKey: [],
  indexes: [],
  foreignKeys: [],
  ...extra,
});

const schema = (...tables: readonly TableDescription[]): SchemaDescription => ({ tables });

const step = (id: string, up: string, snapshot?: SchemaDescription): Migration => ({
  id,
  name: id,
  up,
  down: '',
  ...(snapshot === undefined ? {} : { snapshot }),
});

describe('migrationFork: a column only one branch moved', () => {
  test('a renamed key keeps its new name, and so does a key onto it, beside a branch that saw neither', () => {
    const products = (key: string): TableDescription =>
      table('products', { columns: [column(key)], primaryKey: [key] });
    const lines = (key: string): TableDescription =>
      table('lines', {
        columns: [column('product')],
        foreignKeys: [
          {
            name: 'lines_product_fkey',
            columns: ['product'],
            referencedTable: 'products',
            referencedColumns: [key],
            onDelete: null,
          },
        ],
      });
    const fork = migrationFork([
      step(
        '1_a',
        'create table "products" (code text primary key);',
        schema(lines('code'), products('code')),
      ),
      step(
        '2_left',
        'alter table "products" rename column "code" to "sku";',
        schema(lines('sku'), products('sku')),
      ),
      step(
        '3_right',
        'create table "betas" (id text);',
        schema(table('betas'), lines('code'), products('code')),
      ),
    ]);
    const merged = (name: string) => fork?.merged.tables.find((entry) => entry.name === name);
    expect(merged('products')?.columns.map((each) => each.name)).toEqual(['sku']);
    expect(merged('products')?.primaryKey).toEqual(['sku']);
    expect(merged('lines')?.foreignKeys.map((each) => each.referencedColumns)).toEqual([['sku']]);

    // The key dropped, then its column: the other branch's copy brings neither back.
    const bare = { ...lines('code'), foreignKeys: [] };
    const other = { ...products('sku'), primaryKey: [] };
    const dropped = migrationFork([
      step('1_a', 'create table "products" (code text);', schema(lines('code'), products('code'))),
      step(
        '2_left',
        'alter table "lines" drop constraint "lines_product_fkey"; alter table "products" drop column "code"; alter table "products" add column "sku" text;',
        schema(bare, other),
      ),
      step(
        '3_right',
        'create table "betas" (id text);',
        schema(table('betas'), lines('code'), products('code')),
      ),
    ]);
    expect(dropped?.merged.tables.find((each) => each.name === 'lines')?.foreignKeys).toEqual([]);
  });

  test('an index that carried the column one branch dropped is gone with it, as in Postgres', () => {
    const carrying = (extra: object): TableDescription =>
      table('base', {
        columns: [column('id'), column('title', 2)],
        indexes: [
          {
            name: 'i',
            columns: ['id'],
            unique: false,
            primary: false,
            where: null,
            order: null,
            ...extra,
          },
        ],
      });
    for (const extra of [
      { include: ['title'] },
      { where: 'title is not null' },
      { expression: 'lower(title)' },
    ]) {
      const fork = migrationFork([
        step('1_a', 'create table "base" (id text, title text);', schema(carrying(extra))),
        step('2_left', 'alter table "base" drop column "title";', schema(table('base'))),
        step('3_right', 'create table "betas" (id text);', schema(carrying(extra), table('betas'))),
      ]);
      const base = fork?.merged.tables.find((entry) => entry.name === 'base');
      expect([extra, base?.columns.map((column) => column.name)]).toEqual([extra, ['id']]);
      expect([extra, base?.indexes]).toEqual([extra, []]);
    }
  });

  // Postgres keeps every one of them, so a sidecar that has them under the new name is right.
  test('a column renamed, with the index, the key and the CHECK over it', () => {
    const hung = (name: string): TableDescription =>
      table('base', {
        columns: [column('id'), column(name, 2)],
        primaryKey: [name],
        indexes: [
          {
            name: 'base_note_idx',
            columns: [name, `(lower(${name}))`],
            unique: false,
            primary: false,
            where: null,
            order: null,
          },
        ],
        foreignKeys: [
          {
            name: 'base_note_fk',
            columns: [name],
            referencedTable: 'base',
            referencedColumns: [name],
            onDelete: null,
          },
        ],
        checks: [{ name: 'base_note_check', expression: `length(${name}) > 0` }],
      });
    const first = step('1_a', 'create table "base" (id text, note text);', schema(hung('note')));
    const up = 'alter table "base" rename column "note" to "body";';
    expect(migrationFork([first, step('2_b', up, schema(hung('body')))])).toBeUndefined();
    // One that forgot them is missing what the database holds, and gets it back as it is there.
    const forgot = step(
      '2_b',
      up,
      schema(table('base', { columns: [column('body'), column('id', 2)] })),
    );
    expect(migrationFork([first, forgot])?.lost.map(({ kind, name }) => [kind, name])).toEqual([
      ['index', 'base_note_idx'],
      ['foreign key', 'base_note_fk'],
      ['check', 'base_note_check'],
    ]);
    expect(migrationFork([first, forgot])?.merged.tables[0]).toMatchObject({
      indexes: hung('body').indexes,
      foreignKeys: hung('body').foreignKeys,
      checks: hung('body').checks,
    });
  });

  test('a table renamed to a name that was dropped before, and a UNIQUE renamed, are no fork', () => {
    const keyed = (name: string, key: string): TableDescription =>
      table(name, {
        indexes: [
          { name: key, columns: ['id'], unique: true, primary: false, where: null, order: null },
        ],
      });
    const chain = [
      step(
        '1_a',
        'create table "old" (id text); create table "posts" (id text);',
        schema(table('old'), keyed('posts', 'posts_id_key')),
      ),
      step('2_b', 'drop table "old";', schema(keyed('posts', 'posts_id_key'))),
      step(
        '3_c',
        'alter table "posts" rename constraint "posts_id_key" to "kept_key"; alter table "posts" rename to "old";',
        schema(keyed('old', 'kept_key')),
      ),
    ];
    expect(migrationFork(chain)).toBeUndefined();
  });

  // Generated from a sidecar that never saw the first one: a drop of the old name took it all along.
  test('a renamed column takes with it what another branch hung on it, under the new name', () => {
    const index = (name: string, more: object) => ({
      name,
      columns: ['id'],
      unique: false,
      primary: false,
      where: null,
      order: null,
      ...more,
    });
    const base = (columns: readonly string[], more: Partial<TableDescription> = {}) =>
      table('posts', { columns: columns.map((name, at) => column(name, at + 1)), ...more });
    const notes = (key?: string): TableDescription =>
      table('notes', {
        columns: [column('id'), column('title', 2)],
        ...(key === undefined
          ? {}
          : {
              foreignKeys: [
                {
                  name: 'notes_title_fkey',
                  columns: ['title'],
                  referencedTable: 'posts',
                  referencedColumns: [key],
                  onDelete: null,
                },
              ],
            }),
      });
    const hung = (name: string): Partial<TableDescription> => ({
      indexes: [
        index('posts_carry_idx', { include: [name] }),
        index('posts_key_idx', { columns: [name], unique: true }),
        index('posts_lower_idx', { columns: [], expression: `lower(${name})` }),
        index('posts_some_idx', { where: `${name} is not null` }),
      ],
      checks: [{ name: 'posts_kept_check', expression: `${name} <> 'title'` }],
    });
    const fork = migrationFork([
      step(
        '1_a',
        'create table "posts" (id text, title text);',
        schema(notes(), base(['id', 'title'])),
      ),
      step(
        '2_left',
        `create index "posts_carry_idx" on "posts" (id) include (title);
         create unique index "posts_key_idx" on "posts" (title);
         create index "posts_lower_idx" on "posts" (lower(title));
         create index "posts_some_idx" on "posts" (id) where title is not null;
         alter table "posts" add constraint "posts_kept_check" check (title <> 'title');
         alter table "notes" add constraint "notes_title_fkey" foreign key (title) references "posts" (title);`,
        schema(notes('title'), base(['id', 'title'], hung('title'))),
      ),
      step(
        '3_right',
        'alter table "posts" rename column "title" to "headline"; alter table "posts" rename "id" to "key";',
        schema(notes(), base(['headline', 'key'])),
      ),
    ]);
    const merged = (name: string) => fork?.merged.tables.find((each) => each.name === name);
    expect(merged('posts')?.columns.map((each) => each.name)).toEqual(['headline', 'key']);
    expect(merged('notes')?.foreignKeys.map((each) => each.referencedColumns)).toEqual([
      ['headline'],
    ]);
    expect(merged('posts')?.checks).toEqual([
      { name: 'posts_kept_check', expression: `headline <> 'title'` },
    ]);
    expect(merged('posts')?.indexes).toEqual(
      (hung('headline').indexes ?? []).map((each) => ({
        ...each,
        columns: each.columns.map((name) => (name === 'id' ? 'key' : name)),
      })),
    );
  });

  test('a renamed constraint is the one another branch wrote anew, and a renamed table keeps the keys onto it', () => {
    const posts = (name: string, checks: TableDescription['checks'], more = {}): TableDescription =>
      table(name, { ...(checks === undefined ? {} : { checks }), ...more });
    const old = { name: 'c', expression: 'id is not null' };
    const anew = { name: 'c', expression: `id <> ''` };
    const key = (target: string) => ({
      name: 'notes_id_fkey',
      columns: ['id'],
      referencedTable: target,
      referencedColumns: ['id'],
      onDelete: null,
    });
    const fork = migrationFork([
      step('1_a', 'create table "posts" (id text);', schema(table('notes'), posts('posts', [old]))),
      step(
        '2_left',
        `alter table "posts" drop constraint "c"; alter table "posts" add constraint "c" check (id <> '');
         alter table "notes" add constraint "notes_id_fkey" foreign key (id) references "posts" (id);`,
        schema(table('notes', { foreignKeys: [key('posts')] }), posts('posts', [anew])),
      ),
      step(
        '3_right',
        'alter table "posts" rename constraint "c" to "kept"; alter table "posts" rename to "articles";',
        schema(posts('articles', [{ ...old, name: 'kept' }]), table('notes')),
      ),
    ]);
    expect(fork?.merged.tables.map((each) => each.name)).toEqual(['articles', 'notes']);
    expect(fork?.merged.tables[0]?.checks).toEqual([{ ...anew, name: 'kept' }]);
    expect(fork?.merged.tables[1]?.foreignKeys).toEqual([key('articles')]);
  });

  test('a rename onto a name another branch took is two creates of one name, and onto one that is free is none', () => {
    const posts = (...names: readonly string[]): TableDescription =>
      table('posts', { columns: names.map((name, at) => column(name, at + 1)) });
    const first = step(
      '1_a',
      'create table "posts" (id text, title text, old text);',
      schema(posts('id', 'old', 'title')),
    );
    const added = migrationFork([
      first,
      step(
        '2_left',
        'alter table "posts" add column "headline" text;',
        schema(posts('headline', 'id', 'old', 'title')),
      ),
      step(
        '3_right',
        'alter table "posts" rename column "title" to "headline";',
        schema(posts('headline', 'id', 'old')),
      ),
    ]);
    expect(added?.collisions).toEqual([
      { kind: 'column', table: 'posts', name: 'headline', first: '2_left', again: '3_right' },
    ]);
    // Dropped before, and taken by the renamed one: it is there again.
    const again = migrationFork([
      first,
      step('2_left', 'alter table "posts" drop column "old";', schema(posts('id', 'title'))),
      step(
        '3_left',
        'alter table "posts" rename column "title" to "old";',
        schema(posts('id', 'old')),
      ),
      step(
        '4_right',
        'create table "betas" (id text);',
        schema(table('betas'), posts('id', 'old', 'title')),
      ),
    ]);
    const merged = again?.merged.tables.find((each) => each.name === 'posts');
    expect(merged?.columns.map((each) => each.name)).toEqual(['id', 'old']);
  });

  test('a cast to a type of two words reads no column of either, whatever comment is in it', () => {
    const scores = (...names: readonly string[]): TableDescription =>
      table('scores', {
        columns: names.map((name, at) => column(name, at + 1)),
        checks: [
          { name: 'scores_check', expression: 'score::double /* cast */ precision > 0' },
          { name: 'scores_other_check', expression: 'score::double precision < 9' },
        ],
      });
    const fork = migrationFork([
      step(
        '1_a',
        'create table "scores" (precision text, score text);',
        schema(scores('precision', 'score')),
      ),
      step('2_left', 'alter table "scores" drop column "precision";', schema(scores('score'))),
      step(
        '3_right',
        'create table "betas" (id text);',
        schema(table('betas'), scores('precision', 'score')),
      ),
    ]);
    const merged = fork?.merged.tables.find((each) => each.name === 'scores');
    expect(merged?.columns.map((each) => each.name)).toEqual(['score']);
    expect(merged?.checks?.map((each) => each.name)).toEqual([
      'scores_check',
      'scores_other_check',
    ]);
  });

  test('a function of the dropped column`s name is no reading of it: the CHECK and the index stay', () => {
    const index = (name: string, expression: string) => ({
      name,
      columns: [],
      unique: false,
      primary: false,
      where: null,
      order: null,
      expression,
    });
    const posts = (more: Partial<TableDescription>): TableDescription =>
      table('posts', { columns: [column('slug')], ...more });
    const fork = migrationFork([
      step(
        '1_a',
        'create table "posts" (slug text, lower text);',
        schema(posts({ columns: [column('lower'), column('slug', 2)] })),
      ),
      step('2_left', 'alter table "posts" drop column "lower";', schema(posts({}))),
      step(
        '3_right',
        'alter table "posts" add constraint "posts_slug_check" check (slug = lower(slug)); create index "posts_slug_idx" on "posts" (lower(slug));',
        schema(
          posts({
            columns: [column('lower'), column('slug', 2)],
            checks: [
              { name: 'posts_lower_check', expression: 'lower is not null' },
              { name: 'posts_slug_check', expression: 'slug = lower(slug)' },
            ],
            indexes: [
              index('posts_lower_idx', 'upper("lower")'),
              index('posts_slug_idx', 'lower(slug)'),
            ],
          }),
        ),
      ),
    ]);
    const merged = fork?.merged.tables.find((each) => each.name === 'posts');
    expect(merged?.columns.map((each) => each.name)).toEqual(['slug']);
    expect(merged?.checks?.map((each) => each.name)).toEqual(['posts_slug_check']);
    expect(merged?.indexes.map((each) => each.name)).toEqual(['posts_slug_idx']);
  });
});
