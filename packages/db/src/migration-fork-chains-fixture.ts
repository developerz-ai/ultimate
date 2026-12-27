// TEST-ONLY. Chains that run, each step with the sidecar it wrote: what the fork detector says of them is
// one test's question, and whether Postgres takes them is another's (`migration-fork-oracle.live.test.ts`).

import type { IndexDescription, SchemaDescription, TableDescription } from './introspect';
import { check, index, key, schema, step, table } from './migration-fork-fixture';
import type { Migration } from './migration-ledger';

/** As the catalog spells it: what the chain leaves is compared with that. */
const ruled = (name: string, expression = '(id IS NOT NULL)') => check(name, expression);
const posts = (rule: string | undefined, ...columns: readonly string[]): SchemaDescription =>
  schema(table('posts', ['id', ...columns], rule === undefined ? {} : { checks: [ruled(rule)] }));
/** With `columns` as its primary key: they are `not null`, and an index is behind it. */
const keyed = (of: TableDescription, ...columns: readonly string[]): TableDescription => ({
  ...of,
  primaryKey: columns,
  columns: of.columns.map((each) => ({ ...each, nullable: !columns.includes(each.name) })),
  indexes: [...of.indexes, index(`${of.name}_pkey`, { columns, unique: true, primary: true })],
});
const DROP = 'alter table "posts" drop constraint "c";';
const ADD = 'alter table "posts" add constraint "c" check (id is not null);';
const again = (add: string): string => `do $$ begin
    if not exists (select from pg_constraint where conname = 'c') then ${add} end if;
  end $$;`;
const RULED = 'create table "posts" (id text constraint "c" check (id is not null));';
const KEYED_POSTS = schema(...posts('c').tables.map((each) => keyed(each, 'id')));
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
      [
        'alter table "posts" alter column "x" set not null;',
        schema(
          ...posts('c', 'x').tables.map((each) => ({
            ...each,
            columns: each.columns.map((one) => ({ ...one, nullable: one.name !== 'x' })),
          })),
        ),
      ],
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
      [ANEW, KEYED_POSTS],
      [ANEW, KEYED_POSTS],
    ],
  ],
];

/** A row of `LINEAR` as migrations, with a table and a drop of its rule after it. */
export function linearChain([, up, steps]: (typeof LINEAR)[number]): readonly Migration[] {
  const chain = [
    step('1_a', up, up === KEYED ? KEYED_POSTS : posts('c')),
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
    schema({
      ...slugged([slugKey], 'n', 'slug'),
      checks: [ruled('n_set', `(n <> ''::text)`)],
    }),
  ),
  step(
    '9_i',
    'alter table "posts" drop constraint "n_set";',
    schema(slugged([slugKey], 'n', 'slug')),
  ),
  step(
    '9_j',
    'alter table "posts" drop column "n"; alter table "posts" add column "n" text constraint "n_set" check (true);',
    schema({ ...slugged([slugKey], 'n', 'slug'), checks: [ruled('n_set', 'true')] }),
  ),
];

/** `posts` in `app` after each step, beside the one in `public` that nothing is done to. */
const beside = (more: SchemaDescription['views'], ...tables: readonly TableDescription[]) => ({
  ...schema(...tables, table('posts', ['id', 'slug'])),
  views: [
    { name: 'k', create: ['create view public.k as select id from posts;'] },
    ...(more ?? []),
  ],
});
const inApp = (name: string, columns: readonly string[], ...indexes: readonly string[]) =>
  table(name, columns, { schema: 'app', indexes: indexes.map((each) => index(each)) });
const readerOf = (name: string) => [
  { name: 'v', create: [`create view public.v as select id from app.${name};`] },
  { name: 'w', create: ['create view public.w as select id from v;'] },
];
const under = (sql: string): string =>
  `set /* ours */ local search_path = app, public; ${sql} set local search_path to default;`;
const TWO_POSTS = step(
  '1_a',
  `create table posts (id text, slug text); create table app.posts (id text, slug text);
   create index i on app.posts (id); create view public.k as select id from posts;
   create view public.v as select id from app.posts; create view public.w as select id from v;`,
  beside(readerOf('posts'), inApp('posts', ['id', 'slug'], 'i')),
);

/** One branch whose bare names are of another schema, by a search path that it sets. */
export const UNDER_A_PATH: readonly Migration[] = [
  TWO_POSTS,
  step(
    '2_b',
    under('alter table posts drop column slug; drop index i;'),
    beside(readerOf('posts'), inApp('posts', ['id'])),
  ),
  step(
    '3_c',
    under('alter table posts add column slug text; create index i on posts (id);'),
    beside(readerOf('posts'), inApp('posts', ['id', 'slug'], 'i')),
  ),
  step(
    '4_d',
    under('alter table posts rename to articles;'),
    beside(readerOf('articles'), inApp('articles', ['id', 'slug'], 'i')),
  ),
  step('5_e', 'drop table app.articles cascade;', beside([])),
];

/** Two branches that each add a column of one name, to two tables of one name. */
export const EACH_ITS_OWN: readonly Migration[] = [
  TWO_POSTS,
  step('2_left', 'alter table public.posts add column n text;', {
    ...beside(readerOf('posts')),
    tables: [inApp('posts', ['id', 'slug'], 'i'), table('posts', ['id', 'n', 'slug'])],
  }),
  step(
    '3_right',
    'alter table app.posts add column n text;',
    beside(readerOf('posts'), inApp('posts', ['id', 'n', 'slug'], 'i')),
  ),
];

/** A view that one branch makes anew, and a table it does not read, which the other one renames. */
const readsPosts = (column: string, notes: string): SchemaDescription => ({
  ...schema(table(notes), table('posts', ['id', 'slug'])),
  views: [{ name: 'v', create: [`create view v as select ${column} as id from posts;`] }],
});
export const VIEW_BESIDE_A_RENAME: readonly Migration[] = [
  step(
    '1_a',
    `create table posts (id text, slug text); create table notes (id text);
     create view v as select id from posts;`,
    {
      ...readsPosts('id', 'notes'),
      views: [{ name: 'v', create: ['create view v as select id from posts;'] }],
    },
  ),
  step(
    '2_left',
    'drop view v; create view v as select slug as id from posts;',
    readsPosts('slug', 'notes'),
  ),
  step('3_right', 'alter table notes rename to remarks;', {
    ...readsPosts('id', 'remarks'),
    views: [{ name: 'v', create: ['create view v as select id from posts;'] }],
  }),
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
  checks: [ruled('c')],
  foreignKeys: [key('posts')],
  indexes: [index('u', unique)],
});
const heldState = {
  ...schema(held, target),
  views: [{ name: 'v', create: ['create view "v" as select 1 as one;'] }],
};

/** A constraint, a key and a view that one branch dropped, and the sidecar of one that did not see it. */
export const DROPPED: readonly Migration[] = [
  step(
    '1_a',
    `${TARGET} create table "notes" (id text constraint "c" check (id is not null) constraint "u" unique
       constraint "notes_id_fkey" references "posts" (id)); create view "v" as select 1 as one;`,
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
  keyed(
    table('notes', ['id', 'org'], {
      foreignKeys: [key('posts', 'k', anew ? 'cascade' : null)],
      indexes: [index('i', anew ? { columns: ['org'] } : {})],
    }),
    ...(anew ? ['id', 'org'] : ['id']),
  );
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
