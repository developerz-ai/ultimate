// One branch is no fork, however its SQL is written: `x db migrate` refuses what is taken for one, and a
// chain that runs has nothing to merge.

import { describe, expect, test } from 'bun:test';
import type { IndexDescription, SchemaDescription } from './introspect';
import { migrationFork } from './migration-fork';
import { check, index, schema, step, table } from './migration-fork-fixture';

// Each is refused by `x db migrate` where it is taken for a fork: a chain that runs is none.
describe('migrationFork: one branch, whatever way its SQL is written, is no fork', () => {
  const posts = (rule: boolean, ...columns: readonly string[]): SchemaDescription =>
    schema(table('posts', ['id', ...columns], rule ? { checks: [check('c')] } : {}));
  const first = step('1_a', 'create table "posts" (id text);', posts(true));
  const DROP = 'alter table "posts" drop constraint "c";';
  const again = (add: string) => `do $$ begin
    if not exists (select from pg_constraint where conname = 'c') then ${add} end if;
  end $$;`;
  const ADD = 'alter table "posts" add constraint "c" check (id is not null);';

  test.each([
    [
      'a block that adds what is not there',
      [
        [DROP, posts(false)],
        [again(ADD), posts(true)],
      ],
    ],
    [
      'a block of the migration that dropped it',
      [[`${DROP} ${again(`execute '${ADD}';`)}`, posts(true)]],
    ],
    [
      'a constraint without a name',
      [
        [DROP, posts(false)],
        ['alter table "posts" add check (id is not null);', posts(true)],
      ],
    ],
    [
      'a column that comes back in a block',
      [
        ['alter table "posts" add column "x" text;', posts(true, 'x')],
        ['alter table "posts" drop column "x";', posts(true)],
        [again('alter table posts add column x text;'), posts(true, 'x')],
        ['alter table "posts" alter column "x" set not null;', posts(true, 'x')],
      ],
    ],
    [
      'a table that no sidecar records, made and dropped by each',
      [
        [
          'create temp table "t" (id text); alter table "t" add column "x" text; drop table "t";',
          posts(true),
        ],
        [
          'select id into "t" from "posts"; alter table "t" rename "id" to "x"; drop table "t";',
          posts(true),
        ],
      ],
    ],
    [
      'a primary key that is made anew each time',
      [
        [
          'alter table "posts" drop constraint "posts_pkey"; alter table "posts" add primary key (id);',
          posts(true),
        ],
        [
          'alter table "posts" drop constraint "posts_pkey"; alter table "posts" add primary key (id);',
          posts(true),
        ],
      ],
    ],
  ] as const)('%s', (_, steps) => {
    const chain = [first, ...steps.map(([up, state], at) => step(`${at + 2}_b`, up, state))];
    const last = step(
      '9_z',
      'create table "betas" (id text);',
      schema(table('betas'), ...(chain.at(-1)?.snapshot?.tables ?? [])),
    );
    const drops = [
      ...chain,
      last,
      ...(last.snapshot?.tables.some((each) => each.checks !== undefined) === true
        ? [
            step(
              '9_zz',
              DROP,
              schema(
                table('betas'),
                ...(last.snapshot?.tables ?? [])
                  .slice(1)
                  .map(({ checks: _checks, ...each }) => each),
              ),
            ),
          ]
        : []),
    ];
    drops.forEach((each, at) => {
      expect([each.id, migrationFork(drops.slice(0, at + 1))]).toEqual([each.id, undefined]);
    });
  });

  test('a name that is dropped and made again in a straight line is there', () => {
    const slugged = (indexes: readonly IndexDescription[], ...columns: readonly string[]) =>
      table('posts', ['id', ...columns], { indexes });
    const key = index('posts_slug_key', { columns: ['slug'], unique: true });
    const chain = [
      step(
        '1_a',
        'create table "posts" (id text, slug text unique);',
        schema(slugged([key], 'slug')),
      ),
      step('2_b', 'drop index "posts_slug_key";', schema(slugged([], 'slug'))),
      step('3_c', 'alter table "posts" drop column "slug";', schema(slugged([]))),
      step(
        '4_d',
        'alter table "posts" add column "slug" text unique;',
        schema(slugged([key], 'slug')),
      ),
      step('5_e', 'drop index "posts_slug_key"; drop table "posts";', schema()),
      step(
        '6_f',
        'create table "posts" (id text, slug text unique);',
        schema(slugged([key], 'slug')),
      ),
      step(
        '7_g',
        'alter table "posts" drop constraint "posts_slug_key";',
        schema(slugged([], 'slug')),
      ),
      step(
        '8_h',
        'alter table "posts" add constraint "posts_slug_key" unique (slug), add column "n" text constraint "n_set" check (n <> $$$$);',
        schema({ ...slugged([key], 'n', 'slug'), checks: [check('n_set')] }),
      ),
      step(
        '9_i',
        'alter table "posts" drop constraint "n_set";',
        schema(slugged([key], 'n', 'slug')),
      ),
      step(
        '9_j',
        'alter table "posts" drop column "n"; alter table "posts" add column "n" text constraint "n_set" check (true);',
        schema({ ...slugged([key], 'n', 'slug'), checks: [check('n_set')] }),
      ),
    ];
    chain.forEach((each, at) => {
      expect([each.id, migrationFork(chain.slice(0, at + 1))]).toEqual([each.id, undefined]);
    });
  });
});
