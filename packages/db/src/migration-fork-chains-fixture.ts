// TEST-ONLY. Chains that run, each step with the sidecar it wrote: what the fork detector says of them is
// one test's question, and whether Postgres takes them is another's (`migration-fork-oracle.live.test.ts`).

import type { IndexDescription, SchemaDescription, TableDescription } from './introspect';
import { check, index, key, schema, step, table } from './migration-fork-fixture';
import type { Migration } from './migration-ledger';

const posts = (rule: string | undefined, ...columns: readonly string[]): SchemaDescription =>
  schema(table('posts', ['id', ...columns], rule === undefined ? {} : { checks: [check(rule)] }));
const DROP = 'alter table "posts" drop constraint "c";';
const ADD = 'alter table "posts" add constraint "c" check (id is not null);';
const again = (add: string): string => `do $$ begin
    if not exists (select from pg_constraint where conname = 'c') then ${add} end if;
  end $$;`;
const RULED = 'create table "posts" (id text constraint "c" check (id is not null));';
const KEYED = `${RULED} alter table "posts" add primary key (id);`;
const ANEW =
  'alter table "posts" drop constraint "posts_pkey"; alter table "posts" add primary key (id);';

/** One branch each, whatever way its SQL is written: what it is, how it starts, and its steps. */
export const LINEAR: readonly (readonly [
  string,
  string,
  readonly (readonly [string, SchemaDescription])[],
])[] = [
  [
    'a block that adds what is not there',
    RULED,
    [
      [DROP, posts(undefined)],
      [again(ADD), posts('c')],
    ],
  ],
  [
    'a block of the migration that dropped it',
    RULED,
    [[`${DROP} ${again(`execute '${ADD}';`)}`, posts('c')]],
  ],
  [
    'a constraint without a name',
    RULED,
    [
      ['alter table "posts" rename constraint "c" to "posts_id_check";', posts('posts_id_check')],
      ['alter table "posts" drop constraint "posts_id_check";', posts(undefined)],
      ['alter table "posts" add check (id is not null);', posts('posts_id_check')],
    ],
  ],
  [
    'a column that comes back in a block',
    RULED,
    [
      ['alter table "posts" add column "x" text;', posts('c', 'x')],
      ['alter table "posts" drop column "x";', posts('c')],
      [
        `do $$ begin
          if not exists (select from pg_attribute where attrelid = 'posts'::regclass and attname = 'x')
          then alter table posts add column x text; end if;
        end $$;`,
        posts('c', 'x'),
      ],
      ['alter table "posts" alter column "x" set not null;', posts('c', 'x')],
    ],
  ],
  [
    'a table that no sidecar records, made and dropped by each',
    RULED,
    [
      [
        'create temp table "t" (id text); alter table "t" add column "x" text; drop table "t";',
        posts('c'),
      ],
      [
        'select id into "t" from "posts"; alter table "t" rename "id" to "x"; drop table "t";',
        posts('c'),
      ],
    ],
  ],
  [
    'a primary key that is made anew each time',
    KEYED,
    [
      [ANEW, posts('c')],
      [ANEW, posts('c')],
    ],
  ],
];

/** A row of `LINEAR` as migrations, with a table and a drop of its rule after it. */
export function linearChain([, up, steps]: (typeof LINEAR)[number]): readonly Migration[] {
  const chain = [
    step('1_a', up, posts('c')),
    ...steps.map(([sql, state], at) => step(`${at + 2}_b`, sql, state)),
  ];
  const tables = chain.at(-1)?.snapshot?.tables ?? [];
  const rule = tables[0]?.checks?.[0]?.name;
  const bare = tables.map(({ checks: _, ...each }) => each);
  return [
    ...chain,
    step('9_z', 'create table "betas" (id text);', schema(table('betas'), ...tables)),
    ...(rule === undefined
      ? []
      : [
          step(
            '9_zz',
            `alter table "posts" drop constraint "${rule}";`,
            schema(table('betas'), ...bare),
          ),
        ]),
  ];
}

const unique = { unique: true } as const;
const slugged = (indexes: readonly IndexDescription[], ...columns: readonly string[]) =>
  table('posts', ['id', ...columns], { indexes });
const slugKey = index('posts_slug_key', { columns: ['slug'], ...unique });
const DROP_KEY = 'alter table "posts" drop constraint "posts_slug_key";';

/** A name that is dropped and made again, over and over, in a straight line. */
export const REMADE: readonly Migration[] = [
  step(
    '1_a',
    'create table "posts" (id text, slug text unique);',
    schema(slugged([slugKey], 'slug')),
  ),
  step('2_b', DROP_KEY, schema(slugged([], 'slug'))),
  step('3_c', 'alter table "posts" drop column "slug";', schema(slugged([]))),
  step(
    '4_d',
    'alter table "posts" add column "slug" text unique;',
    schema(slugged([slugKey], 'slug')),
  ),
  step('5_e', `${DROP_KEY} drop table "posts";`, schema()),
  step(
    '6_f',
    'create table "posts" (id text, slug text unique);',
    schema(slugged([slugKey], 'slug')),
  ),
  step('7_g', DROP_KEY, schema(slugged([], 'slug'))),
  step(
    '8_h',
    'alter table "posts" add constraint "posts_slug_key" unique (slug), add column "n" text constraint "n_set" check (n <> $$$$);',
    schema({ ...slugged([slugKey], 'n', 'slug'), checks: [check('n_set')] }),
  ),
  step(
    '9_i',
    'alter table "posts" drop constraint "n_set";',
    schema(slugged([slugKey], 'n', 'slug')),
  ),
  step(
    '9_j',
    'alter table "posts" drop column "n"; alter table "posts" add column "n" text constraint "n_set" check (true);',
    schema({ ...slugged([slugKey], 'n', 'slug'), checks: [check('n_set')] }),
  ),
];

/** What a foreign key is onto. */
const target = table('posts', ['id'], { indexes: [index('posts_id_key', unique)] });
const TARGET = 'create table "posts" (id text unique);';
const besideOf = (state: SchemaDescription): Migration =>
  step('3_right', 'create table "betas" (id text);', {
    ...state,
    tables: [table('betas'), ...state.tables],
  });

const held = table('notes', ['id'], {
  checks: [check('c')],
  foreignKeys: [key('posts')],
  indexes: [index('u', unique)],
});
const heldState = {
  ...schema(held, target),
  views: [{ name: 'v', create: ['create view "v" as select 1;'] }],
};

/** A constraint, a key and a view that one branch dropped, and the sidecar of one that did not see it. */
export const DROPPED: readonly Migration[] = [
  step(
    '1_a',
    `${TARGET} create table "notes" (id text constraint "c" check (id is not null) constraint "u" unique
       constraint "notes_id_fkey" references "posts" (id)); create view "v" as select 1;`,
    heldState,
  ),
  step(
    '2_left',
    `drop view "v"; alter table "notes" drop constraint "c", drop constraint "notes_id_fkey";
     alter table "notes" drop constraint "u";`,
    schema(table('notes'), target),
  ),
  besideOf(heldState),
];

/** `notes` before one branch wrote its key, its index and its rule anew, and after. */
export const notesOf = (anew: boolean): TableDescription =>
  table('notes', ['id', 'org'], {
    primaryKey: anew ? ['id', 'org'] : ['id'],
    foreignKeys: [key('posts', 'k', anew ? 'cascade' : null)],
    indexes: [index('i', anew ? { columns: ['org'] } : {})],
  });
export const viewOf = (anew: boolean) => ({
  name: 'v',
  create: [`create view "v" as select ${anew ? 'org' : 'id'} from notes;`],
});
const stateOf = (anew: boolean, ...more: readonly TableDescription[]): SchemaDescription => ({
  ...schema(...more, notesOf(anew), target),
  views: [viewOf(anew)],
});

export const ANEW_UNDER_ITS_NAME: readonly Migration[] = [
  step(
    '1_a',
    `${TARGET} create table "notes" (id text primary key constraint "k" references "posts" (id), org text);
     create index "i" on "notes" (id); create view "v" as select id from notes;`,
    stateOf(false),
  ),
  step(
    '2_left',
    `create table "extra" (id text); drop view "v"; alter table "notes" drop constraint "notes_pkey"; alter table "notes" add primary key (id, org);
     alter table "notes" drop constraint "k"; alter table "notes" add constraint "k" foreign key (id) references "posts" (id) on delete cascade;
     drop index "i"; create index "i" on "notes" (org); create view "v" as select org from notes;`,
    stateOf(true, table('extra')),
  ),
  besideOf(stateOf(false)),
];
