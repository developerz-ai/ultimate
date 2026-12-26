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
