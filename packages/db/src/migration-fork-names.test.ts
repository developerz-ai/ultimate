// What has a name in a schema is one question, whoever asks: a table, a view, an index, the index of a
// materialized view and the one behind a constraint. The plain cases of what a replay on Postgres found
// (`migration-fork-oracle.live.test.ts`) are here too: a chain that runs is not refused.

import { describe, expect, test } from 'bun:test';
import type { SchemaDescription, TableDescription } from './introspect';
import { type MigrationFork, migrationFork } from './migration-fork';
import { check, index, schema, step, table } from './migration-fork-fixture';
import type { Migration } from './migration-ledger';

const inApp = (name: string, ...columns: readonly string[]): TableDescription =>
  table(name, ['id', ...columns], { schema: 'app' });
type Step = readonly [string, SchemaDescription];
const chainOf = (...parts: readonly Step[]): Migration[] =>
  parts.map(([up, state], at) => step(`${at + 1}_m`, up, state));
const forkOf = (...parts: readonly Step[]): MigrationFork =>
  migrationFork(chainOf(...parts)) ?? expect.unreachable('two branches are a fork');
const collisionsOf = (...parts: readonly Step[]) =>
  (migrationFork(chainOf(...parts))?.collisions ?? []).map(
    ({ kind, is, name, first, again, missing }) =>
      [is ?? kind, name, first, again, ...(missing === true ? ['missing'] : [])].join(' '),
  );
const namesOf = (items: readonly { readonly name: string }[] | undefined): readonly string[] =>
  (items ?? []).map((each) => each.name);
const tableIn = (fork: MigrationFork, name: string): TableDescription | undefined =>
  fork.merged.tables.find((each) => each.name === name);

const posts = (...indexes: readonly string[]): TableDescription =>
  table('posts', ['id'], { indexes: indexes.map((name) => index(name)) });
const BASE = 'create table "posts" (id text); create table "notes" (id text);';

describe('migrationFork: a name has one holder in its schema', () => {
  test('an index one branch renamed to it: a build of the other collides, and one that asks does not', () => {
    const chain = (up: string) =>
      [
        [`${BASE} create index "i" on "posts" (id);`, schema(posts('i'), table('notes'))],
        ['alter index "i" rename to "j";', schema(posts('j'), table('notes'))],
        [up, schema(posts('i'), table('notes', ['id'], { indexes: [index('j')] }))],
      ] as const;
    // Recorded first where it was made: the rename is of that index.
    expect(collisionsOf(...chain('create index "j" on "notes" (id);'))).toEqual([
      'index j 1_m 3_m',
    ]);
    const asks = chain('create index if not exists "j" on "notes" (id);');
    expect(collisionsOf(...asks)).toEqual([]);
    // Nothing was built: the name is on the other table.
    expect(namesOf(tableIn(forkOf(...asks), 'notes')?.indexes)).toEqual([]);
  });

  test('the index of a materialized view: no table is renamed to it', () => {
    const create = 'create materialized view "v" as select 1 as id;';
    const built = 'create index "articles" on "v" (id);';
    const views = (...indexes: readonly string[]) => [
      { name: 'v', materialized: true as const, create: [create, ...indexes] },
    ];
    expect(
      collisionsOf(
        [`create table "posts" (id text); ${create}`, { ...schema(posts()), views: views() }],
        [built, { ...schema(posts()), views: views(built) }],
        [
          'alter table "posts" rename to "articles";',
          { ...schema(table('articles')), views: views() },
        ],
      ),
    ).toEqual(['index articles 2_m 3_m']);
  });

  test('an index that was in another schema than `public` is missing by its bare name too', () => {
    const own = (name: string) =>
      schema(table('t', ['id'], { schema: 'app', indexes: [index(name)] }), table('z'));
    expect(
      collisionsOf(
        [
          'create table z (id text); create table app.t (id text); create index i on app.t (id);',
          own('i'),
        ],
        ['alter index app.i rename to k;', own('k')],
        ['alter index i rename to j;', own('j')],
      ),
    ).toEqual(['index i 2_m 3_m missing']);
  });

  test('a table of one name in another schema is another table', () => {
    const [a, b, z] = [inApp('posts'), table('posts'), table('z')];
    const first: Step = [
      'create table app.posts (id text); create table public.posts (id text);',
      schema(a, b),
    ];
    const dropped = ['drop table app.posts;', schema(b)] as const;
    expect(
      migrationFork(chainOf(first, dropped, ['drop table public.posts;', schema()])),
    ).toBeUndefined();
    const fork = forkOf(first, dropped, ['create table "z" (id text);', schema(a, b, z)]);
    expect(fork.merged.tables.map((each) => [each.schema, each.name])).toEqual([
      ['public', 'posts'],
      ['public', 'z'],
    ]);
    // A view that `public` makes under a name another schema has, and one that asks for it there.
    const view = { name: 'posts', create: ['create view "public"."posts" as select 1;'] };
    const app = schema(a, z);
    expect(
      migrationFork(
        chainOf(
          ['create table app.posts (id text); create table z (id text);', app],
          [
            'alter table if exists posts rename to old; create view posts as select 1;',
            { ...app, views: [view] },
          ],
        ),
      ),
    ).toBeUndefined();
  });

  test('any number of unnamed builds over one column are named in one go', () => {
    const names = Array.from({ length: 1500 }, (_, at) => `posts_id_idx${at === 0 ? '' : at}`);
    const up = names.map(() => 'create index on posts (id);').join('\n');
    expect(
      migrationFork(
        chainOf(['create table posts (id text);', schema(posts())], [up, schema(posts(...names))]),
      ),
    ).toBeUndefined();
  });

  test('an index with the name Postgres would give is not the one it names', () => {
    const both = ['posts_id_idx', 'posts_id_idx1'];
    const fork = forkOf(
      ['create table posts (id text);', schema(posts())],
      ['create table z (id text);', schema(posts(), table('z'))],
      [
        'create index posts_id_idx on posts (id); create index on posts (id);',
        schema(posts(...both)),
      ],
    );
    expect(namesOf(tableIn(fork, 'posts')?.indexes)).toEqual(both);
  });

  test('an index built without a name, renamed, and built again is two', () => {
    const own = schema(posts('j', 'posts_id_idx'));
    expect(
      forkOf(
        [
          'create table posts (id text); create index on posts (id); alter index posts_id_idx rename to j; create index on posts (id);',
          own,
        ],
        ['drop index posts_id_idx; create table z (id text);', schema(posts('j'), table('z'))],
        ['select 1;', own],
      ).staleIndexes,
    ).toEqual([{ table: 'posts', name: 'posts_id_idx', droppedBy: '2_m' }]);
  });

  test('two branches that each build one index without a name have two', () => {
    const fork = forkOf(
      [BASE, schema(posts(), table('notes'))],
      ['create index on posts (id);', schema(posts('posts_id_idx'), table('notes'))],
      [
        'create unique index on posts (id);',
        schema(
          table('posts', ['id'], { indexes: [index('posts_id_idx', { unique: true })] }),
          table('notes'),
        ),
      ],
    );
    expect(namesOf(tableIn(fork, 'posts')?.indexes)).toEqual(['posts_id_idx', 'posts_id_idx1']);
  });
});

describe('migrationFork: what one branch took away', () => {
  const keyed = (...primaryKey: readonly string[]) => table('posts', ['id'], { primaryKey });
  const KEYED = 'create table "posts" (id text primary key);';
  const DROP_KEY = 'alter table "posts" drop constraint "posts_pkey";';

  test('a primary key does not come back from a sidecar of before, and is told', () => {
    const z = table('z');
    for (const [left, right] of [
      [`${DROP_KEY} create table "z" (id text);`, 'select 1;'],
      [DROP_KEY, 'create table "z" (id text);'],
    ] as const) {
      const isLeft = left.includes('"z"');
      const fork = forkOf(
        [KEYED, schema(keyed('id'))],
        [left, schema(keyed(), ...(isLeft ? [z] : []))],
        [right, schema(keyed('id'), ...(isLeft ? [] : [z]))],
      );
      expect(tableIn(fork, 'posts')?.primaryKey).toEqual([]);
      expect(fork.stale).toEqual([
        { kind: 'column', is: 'constraint', table: 'posts', name: 'posts_pkey', droppedBy: '2_m' },
      ]);
    }
  });

  test('a statement that asks for the table does none of its clauses where that is gone', () => {
    const own = (...columns: readonly string[]) => schema(table('posts', columns), table('z'));
    const chain = (up: string) =>
      [
        ['create table posts (id text, title text); create table z (id text);', own('id', 'title')],
        ['alter table posts drop column title; drop table posts;', schema(table('z'))],
        [up, own('id')],
      ] as const;
    expect(collisionsOf(...chain('alter table if exists posts drop column title;'))).toEqual([]);
    expect(collisionsOf(...chain('alter table posts drop column title;'))).toEqual([
      'table posts 2_m 3_m missing',
    ]);
  });

  test('an index stays dropped beside a CHECK of its name, and not beside a UNIQUE', () => {
    const chain = (rule: string, right: TableDescription) =>
      [
        ['create table posts (id text); create index i on posts (id);', schema(posts('i'))],
        ['drop index i;', schema(posts())],
        [`alter table posts add constraint i ${rule};`, schema(right)],
      ] as const;
    const checked = { ...posts('i'), checks: [check('i')] };
    const fork = forkOf(...chain('check (id is not null)', checked));
    expect(namesOf(tableIn(fork, 'posts')?.indexes)).toEqual([]);
    expect(namesOf(tableIn(fork, 'posts')?.checks)).toEqual(['i']);
    const keyed = table('posts', ['id'], { indexes: [index('i', { unique: true })] });
    expect(migrationFork(chainOf(...chain('unique (id)', keyed)))).toBeUndefined();
  });

  test('a UNIQUE that one migration drops, makes and drops again is dropped', () => {
    const key = table('posts', ['id'], { indexes: [index('k', { unique: true })] });
    const fork = forkOf(
      ['create table posts (id text constraint k unique);', schema(key)],
      [
        `alter table posts drop constraint k; alter table posts add constraint k unique (id);
         alter table posts drop constraint k;`,
        schema(posts()),
      ],
      ['select 1;', schema(key)],
    );
    expect(fork.staleIndexes).toEqual([{ table: 'posts', name: 'k', droppedBy: '2_m' }]);
  });

  test('an index made anew under its name is told where the newest sidecar has the old one', () => {
    const own = (column: string, ...more: readonly TableDescription[]) =>
      schema(
        table('posts', ['id', 'slug'], { indexes: [index('i', { columns: [column] })] }),
        ...more,
      );
    const fork = forkOf(
      ['create table posts (id text, slug text); create index i on posts (id);', own('id')],
      ['drop index i; create index i on posts (slug);', own('slug')],
      ['select 1;', own('id')],
    );
    expect(fork.lost).toEqual([{ kind: 'index', table: 'posts', name: 'i', recordedBy: '2_m' }]);
    expect(tableIn(fork, 'posts')?.indexes[0]?.columns).toEqual(['slug']);
  });

  test('an index that `if not exists` found is the other branch`s, and the newest sidecar is told so', () => {
    const own = (...columns: readonly string[]) =>
      schema(
        table('posts', ['id', 'slug'], {
          indexes: columns.map((column) => index('i', { columns: [column] })),
        }),
      );
    const fork = forkOf(
      ['create table posts (id text, slug text);', own()],
      ['create index i on posts (slug);', own('slug')],
      ['create index if not exists i on posts (id);', own('id')],
    );
    expect(fork.lost).toEqual([{ kind: 'index', table: 'posts', name: 'i', recordedBy: '2_m' }]);
    expect(tableIn(fork, 'posts')?.indexes[0]?.columns).toEqual(['slug']);
  });

  test('a rename of what the other branch replaced is of the new thing', () => {
    // The key of its name is gone; the CHECK that has it now is what `rename constraint` finds.
    const own = (...primaryKey: readonly string[]) => table('posts', ['id'], { primaryKey });
    const keyed = (name: string) => ({
      ...own('id'),
      indexes: [index(name, { unique: true, primary: true })],
    });
    const fork = forkOf(
      ['create table posts (id text constraint k primary key);', schema(keyed('k'))],
      [
        `alter table posts drop constraint k; alter table posts add constraint k check (id <> '');`,
        schema({ ...own(), checks: [check('k')] }),
      ],
      ['alter table posts rename constraint k to c;', schema(keyed('c'))],
    );
    expect(namesOf(tableIn(fork, 'posts')?.checks)).toEqual(['c']);
    expect(namesOf(tableIn(fork, 'posts')?.indexes)).toEqual([]);
    expect(tableIn(fork, 'posts')?.primaryKey).toEqual([]);
  });

  test('an index renamed to the name of a dropped one is told where the newest sidecar has that', () => {
    const own = (...columns: readonly string[]) =>
      schema(
        table('posts', ['id', 'slug'], {
          indexes: columns.map((column, at) => index(at === 0 ? 'i' : 'j', { columns: [column] })),
        }),
      );
    const fork = forkOf(
      [
        'create table posts (id text, slug text); create index i on posts (id); create index j on posts (slug);',
        own('id', 'slug'),
      ],
      ['drop index i; alter index j rename to i;', own('slug')],
      ['select 1;', own('id', 'slug')],
    );
    expect(fork.lost).toEqual([{ kind: 'index', table: 'posts', name: 'i', recordedBy: '2_m' }]);
    expect(fork.staleIndexes).toEqual([{ table: 'posts', name: 'j', droppedBy: '2_m' }]);
  });

  test('a column that one branch dropped does not come back with the new name of its table', () => {
    const own = (name: string, ...columns: readonly string[]) => schema(table(name, columns));
    const fork = forkOf(
      ['create table posts (id text, slug text);', own('posts', 'id', 'slug')],
      ['alter table posts drop column slug;', own('posts', 'id')],
      ['alter table posts rename to articles;', own('articles', 'id', 'slug')],
    );
    expect(namesOf(tableIn(fork, 'articles')?.columns)).toEqual(['id']);
  });
});

describe('migrationFork: one branch that uses a name again is no fork', () => {
  test('an index of one name in another schema is not the one a bare rename is of', () => {
    const app = table('notes', ['id'], {
      schema: 'app',
      indexes: [index('posts_pkey', { unique: true })],
    });
    const own = table('posts', ['id'], { indexes: [index('k', { unique: true })] });
    expect(
      migrationFork(
        chainOf(
          ['create table app.notes (id text constraint posts_pkey unique);', schema(app)],
          [
            `create table posts (id text constraint posts_pkey unique);
             alter index posts_pkey rename to k;`,
            schema(app, own),
          ],
        ),
      ),
    ).toBeUndefined();
    // One that asks found nothing in `public`, though its sidecar has the other no more.
    expect(
      migrationFork(
        chainOf(
          ['create table app.notes (id text); create table z (id text);', schema(app, table('z'))],
          ['alter table if exists notes rename to old; drop table app.notes;', schema(table('z'))],
        ),
      ),
    ).toBeUndefined();
  });

  const slugged = schema(table('posts', ['id', 'slug']));
  test.each([
    // Postgres drops before it adds, whatever the text says first.
    'alter table posts add column slug text, drop column slug;',
    // What a block took away is not read: nothing is certain after it.
    `do $$ begin execute 'alter table posts drop column slug'; end $$; alter table posts add column slug text;`,
  ])('%s', (up) => {
    const chain = chainOf(['create table posts (id text, slug text);', slugged], [up, slugged]);
    expect(migrationFork(chain)).toBeUndefined();
  });

  test('a CHECK and an index of one name: the constraint is what is renamed', () => {
    const own = (rule: string, ...names: readonly string[]) =>
      schema({ ...posts(...names), checks: [check(rule)] });
    expect(
      migrationFork(
        chainOf(
          ['create table posts (id text constraint k check (id is not null));', own('k')],
          [
            'create unique index k on posts (id); alter table posts rename constraint k to c;',
            own('c', 'k'),
          ],
        ),
      ),
    ).toBeUndefined();
  });

  test('a new table under the name of an old one, and a column of its own that it drops', () => {
    const own = (name: string, ...columns: readonly string[]) => table(name, columns);
    const old = own('articles', 'id', 'kind');
    expect(
      migrationFork(
        chainOf(
          ['create table posts (id text, kind text);', schema(own('posts', 'id', 'kind'))],
          ['alter table posts rename to articles;', schema(old)],
          [
            'create table posts (id text, kind text); alter table posts drop column kind;',
            schema(old, own('posts', 'id')),
          ],
        ),
      ),
    ).toBeUndefined();
  });

  test('`alter index` renames a table as well, and `if not exists` that finds one makes none', () => {
    const own = (name: string) => schema(table(name, ['id']));
    expect(
      migrationFork(
        chainOf(
          ['create table posts (id text);', own('posts')],
          ['alter index posts rename to articles;', own('articles')],
          ['create table if not exists articles (id text, slug text);', own('articles')],
        ),
      ),
    ).toBeUndefined();
    // Beside another branch: its own sidecar has the column, and the table is the other's.
    const fork = forkOf(
      ['create table z (id text);', schema(table('z'))],
      [
        'create table posts (id text, title text);',
        schema(table('posts', ['id', 'title']), table('z')),
      ],
      [
        'create table if not exists posts (id text, slug text);',
        schema(table('posts', ['id', 'slug']), table('z')),
      ],
    );
    expect(namesOf(tableIn(fork, 'posts')?.columns)).toEqual(['id', 'title']);
  });
});
