// When two sidecars describe one thing as two: by what Postgres would read, not by how it is written. A
// literal is data and a quoted name a name, so neither is folded; the rest is, and no space counts.

import { describe, expect, test } from 'bun:test';
import type { SchemaDescription, TableDescription } from './introspect';
import { migrationFork } from './migration-fork';
import {
  CASCADED,
  EACH_ITS_OWN,
  UNDER_A_PATH,
  VIEW_BESIDE_A_RENAME,
} from './migration-fork-chains-fixture';
import { check, index, key, schema, step, table } from './migration-fork-fixture';
import type { Migration } from './migration-ledger';
import { spelledAlike, withRelation } from './sql-tokens';

type Step = readonly [string, SchemaDescription];
const forkOf = (...parts: readonly Step[]) =>
  migrationFork(parts.map(([up, state], at) => step(`${at + 1}_m`, up, state)));
const lostOf = (...parts: readonly Step[]) =>
  (forkOf(...parts)?.lost ?? []).map((each) => [each.kind, each.name, each.recordedBy].join(' '));

describe('two spellings of one expression', () => {
  test.each([
    [`status <> 'draft'`, `STATUS  <>'draft'`],
    [`"status" /* its */ <> 'draft' -- one`, `status <> 'draft'`],
    ['"isFlag" is NULL', '"isFlag" is null'],
    ['U&"stat\\0075s" > 0', 'status > 0'],
  ])('%s is %s', (one, other) => {
    expect(spelledAlike(one)).toBe(spelledAlike(other));
  });

  test.each([
    [`status <> 'draft'`, `status <> 'DRAFT'`],
    [`status <> 'a b'`, `status <> 'ab'`],
    [`status <> 'a(b)'`, `status <> 'ab'`],
    ['"Status" > 0', 'status > 0'],
    ['flag is null', 'flag is "null"'],
    ['"a b" > 0', 'a b > 0'],
    ['a and (b or c)', '(a and b) or c'],
    ['body = $$A$$', 'body = $$a$$'],
    ['select 1e2', 'select 1 e2'],
    ['select 1.5', 'select 1 .5'],
  ])('%s is not %s', (one, other) => {
    expect(spelledAlike(one)).not.toBe(spelledAlike(other));
  });
});

describe('migrationFork: a thing one branch made anew, and the sidecar of before', () => {
  test('a CHECK that differs in a literal alone', () => {
    const own = (literal: string) =>
      schema(table('posts', ['id'], { checks: [check('c', `id <> '${literal}'`)] }));
    const rule = (literal: string) => `constraint c check (id <> '${literal}')`;
    expect(
      lostOf(
        [`create table posts (id text ${rule('draft')});`, own('draft')],
        [`alter table posts drop constraint c, add ${rule('DRAFT')};`, own('DRAFT')],
        ['select 1;', own('draft')],
      ),
    ).toEqual(['check c 2_m']);
  });

  test('an index of a materialized view over another column, and no view that only follows a rename', () => {
    const create = 'create materialized view v as select id as a, id as b from posts;';
    const built = (column: string) => `create index i on v (${column});`;
    const own = (column: string, from = 'posts'): SchemaDescription => ({
      ...schema(table(from)),
      views: [
        {
          name: 'v',
          materialized: true,
          create: [create.replace('posts', from), built(column)],
        },
      ],
    });
    const base: Step = [`create table posts (id text); ${create} ${built('a')}`, own('a')];
    const left: Step = [`drop index i; ${built('b')}`, own('b')];
    const fork = forkOf(base, left, ['select 1;', own('a')]);
    expect(fork?.lost.map((each) => [each.kind, each.name])).toEqual([['index', 'i']]);
    expect(fork?.merged.views?.[0]?.create[1]).toBe(built('b'));
    // One branch: the view is made anew, and its text follows the table that is renamed after.
    expect(
      forkOf(
        base,
        [`drop materialized view v; ${create} ${built('b')}`, own('b')],
        ['alter table posts rename to articles;', own('b', 'articles')],
      ),
    ).toBeUndefined();
  });

  test('a table that both make with `if not exists`: the first one is there, whatever the second says', () => {
    const own = (dataType: string, ...primaryKey: readonly string[]) => {
      const made = table('t', ['id'], { primaryKey });
      return schema(
        { ...made, columns: made.columns.map((each) => ({ ...each, dataType })) },
        table('z'),
      );
    };
    const make = (type: string) => `create table if not exists public.t (id ${type});`;
    const base: Step = ['create table z (id text);', schema(table('z'))];
    const left: Step = [make('text'), own('text')];
    expect(lostOf(base, left, [make('integer'), own('integer')])).toEqual(['column id 2_m']);
    // Told as long as the newest sidecar says it, whoever wrote that.
    const after: Step = ['create index i on z (id);', own('integer')];
    expect(lostOf(base, left, [make('integer'), own('integer')], after)).toContain('column id 2_m');
    expect(lostOf(base, left, [make('text primary key'), own('text', 'id')])).toEqual([]);
    expect(forkOf(base, left, [make('text primary key'), own('text', 'id')])?.stale).toEqual([
      { kind: 'column', is: 'constraint', table: 't', name: 't_pkey', droppedBy: '2_m' },
    ]);
    // A column that only the second has was never made.
    const wide = own('text').tables.map((each) =>
      each.name === 't' ? { ...table('t', ['id', 'slug']), indexes: [index('t_slug_key')] } : each,
    );
    const second: Step = [make('text, slug text unique'), schema(...wide)];
    const told = forkOf(base, left, second);
    expect(told?.stale.map(({ name, droppedBy }) => [name, droppedBy])).toEqual([['slug', '2_m']]);
    expect(told?.merged).toEqual(own('text'));
    // One branch that asks for what it has.
    expect(forkOf(base, left, [make('text'), own('text')])).toBeUndefined();
  });
});

describe('migrationFork: what is compared of an index and of a view', () => {
  test('the columns that an index only includes', () => {
    const own = (...include: readonly string[]) =>
      schema(table('posts', ['a', 'b', 'id'], { indexes: [index('i', { include })] }));
    const make = (included: string) =>
      `create index if not exists i on posts (id) include (${included});`;
    const base: Step = [
      'create table posts (a text, b text, id text);',
      schema(table('posts', ['a', 'b', 'id'])),
    ];
    const [left, right]: readonly Step[] = [
      [make('a'), own('a')],
      [make('b'), own('b')],
    ];
    if (left === undefined || right === undefined) return expect.unreachable('two');
    expect(lostOf(base, left, right)).toEqual(['index i 2_m']);
    expect(forkOf(base, left, left)).toBeUndefined();
    const plain = schema(table('posts', ['a', 'b', 'id'], { indexes: [index('i')] }));
    const bare = 'create index if not exists i on posts (id);';
    expect(forkOf(base, [bare, plain], [bare, plain])).toBeUndefined();
  });

  test('a view made anew is told, though another branch renamed what it does not read', () => {
    expect(migrationFork(VIEW_BESIDE_A_RENAME)?.lost).toEqual([
      { kind: 'view', table: 'v', name: 'v', recordedBy: '2_left' },
    ]);
    expect(migrationFork(VIEW_BESIDE_A_RENAME.slice(0, 2))).toBeUndefined();
  });
});

describe('migrationFork: a search path that the migration sets', () => {
  test('one branch is no fork at any step, whatever its bare names are of', () => {
    UNDER_A_PATH.forEach(({ id }, at) => {
      expect([id, migrationFork(UNDER_A_PATH.slice(0, at + 1))]).toEqual([id, undefined]);
    });
  });

  test('two branches: a bare name is told of nothing, one with its schema is judged', () => {
    const [first, left, right] = EACH_ITS_OWN;
    if (first === undefined || left === undefined || right === undefined)
      return expect.unreachable('three');
    const up = right.up.replace('app.posts', 'posts');
    const bare = { ...right, up: `set local search_path = app, public; ${up}` };
    expect(migrationFork([first, left, bare])).toBeUndefined();
    const fork = migrationFork([first, left, right]);
    expect(fork?.collisions).toEqual([]);
    expect(
      fork?.merged.tables.map((each) => [each.schema, each.columns.map(({ name }) => name)]),
    ).toEqual([
      ['app', ['id', 'n', 'slug']],
      ['public', ['id', 'n', 'slug']],
    ]);
  });

  test('what qualified statements said before a bare one still holds', () => {
    const [t, x, z] = [table('t'), table('x'), table('z')];
    const base: Step = ['create table t (id text); create table x (id text);', schema(t, x)];
    const left: Step = ['create table z (id text);', schema(t, x, z)];
    const own = schema(table('t', ['id', 'n']));
    const right: Step = [
      'drop table public.x; set local search_path = app, public; alter table t add column n text;',
      own,
    ];
    // The table of the other branch is no business of the bare name, and is told.
    expect(lostOf(base, left, right)).toEqual(['table z 2_m']);
    // A sidecar that still has the one that was dropped is behind.
    const late: Step = ['create table q (id text);', schema(...own.tables, x, z, table('q'))];
    expect(
      forkOf(base, left, right, late)?.stale.map((each) => [each.name, each.droppedBy]),
    ).toEqual([['x', '3_m']]);
    const after: Step = ['alter table public.x add column n text;', own];
    expect(forkOf(base, right, after)?.collisions).toHaveLength(1);
  });

  test('a view that does not name what a bare rename is of is told', () => {
    const [first, left, right] = VIEW_BESIDE_A_RENAME;
    if (first === undefined || left === undefined || right === undefined)
      return expect.unreachable('three');
    const bare = { ...right, up: `set local search_path = public; ${right.up}` };
    expect(migrationFork([first, left, bare])?.lost.map(({ name }) => name)).toEqual(['v']);
  });

  // What a rename or a `cascade` reaches is not under the name: its own sidecar says it.
  test.each([
    ['alter table t rename to u;', [table('u')], 'u'],
    ['alter table t rename column id to no;', [table('t', ['no'])], 't'],
    ['drop table t cascade;', [], undefined],
  ])('one branch under a path, %s, with what hangs on it', (up, own, on) => {
    const noted = (to: string | undefined, column = 'id') => ({
      ...table('notes'),
      foreignKeys: to === undefined ? [] : [{ ...key(to), referencedColumns: [column] }],
    });
    const state = (tables: readonly TableDescription[], to?: string): SchemaDescription => {
      const column = tables[0]?.columns[0]?.name ?? 'id';
      const views =
        to === undefined
          ? []
          : [
              { name: 'v', create: [`create view v as select ${column} from ${to};`] },
              { name: 'w', create: ['create view w as select id from v;'] },
            ];
      return { ...schema(noted(to, column), ...tables), ...(to === undefined ? {} : { views }) };
    };
    const make =
      'create table t (id text unique); create table notes (id text constraint notes_id_fkey references t (id)); create view v as select id from t; create view w as select id from v;';
    const anew =
      'alter table notes drop constraint notes_id_fkey; alter table notes add constraint notes_id_fkey foreign key (id) references t (id); drop view w; drop view v; create view v as select id from t; create view w as select id from v;';
    const base: Step = [make, state([table('t')], 't')];
    expect(
      forkOf(base, [anew, base[1]], [`set local search_path = public; ${up}`, state(own, on)]),
    ).toBeUndefined();
  });

  test('a migration without a sidecar moves the path of the session too', () => {
    const [bare, wide] = [schema(table('t')), schema(table('t', ['id', 'n']))];
    const { snapshot: _, ...hand } = step('3_hand', 'set search_path = app, public;', bare);
    const add = 'alter table t add column n text;';
    const chain = (path: readonly Migration[]) => [
      step('1_a', 'create table t (id text);', bare),
      step('2_left', add, wide),
      ...path,
      step('4_own', 'select 1;', wide),
      step('5_right', add, wide),
    ];
    expect(migrationFork(chain([]))?.collisions).toHaveLength(1);
    expect(migrationFork(chain([hand]))).toBeUndefined();
  });

  // The same two adds of one table: a collision where the text says that it is one table.
  test.each([
    ['set search_path = app, public;', '', false],
    ["select pg_catalog.set_config('search_path', 'app, public', false);", '', false],
    ["set schema 'public';", '', false],
    ["do $$ begin perform set_config('search_path', 'app, public', false); end $$;", '', false],
    ['', 'set search_path = app, public;', false],
    ['', 'set local search_path = app, public;', true],
    ['', "select set_config('search_path', 'app, public', true);", true],
    [`create function f() returns int language sql set search_path = app as 'select 1';`, '', true],
    [
      `do $$ declare path text := current_setting('search_path'); begin
        perform set_config('search_path', 'app', true); perform set_config('search_path', path, true);
      end $$;`,
      '',
      true,
    ],
    ["comment on table t is 'set search_path = app';", '', true],
    ["select 'x; set search_path = app';", '', true],
    ["select $$set_config ( 'search_path' , 'app' , false )$$;", '', true],
    ["select set_config('x.tenant', 'search_path', true);", '', true],
  ])('%s then, or %s in the migration before: told is %#', (own, before, isTold) => {
    const [bare, wide] = [schema(table('t')), schema(table('t', ['id', 'n']))];
    const add = 'alter table t add column n text;';
    const base: Step = ['create table t (id text);', bare];
    const chain = [base, [add, wide], [before, wide], [`${own} ${add}`, wide]] as const;
    expect(forkOf(...chain)?.collisions.map((each) => each.again) ?? []).toEqual(
      isTold ? ['4_m'] : [],
    );
    // Whoever writes the schema is judged under any path.
    const said: Step = [`${own} alter table public.t add column n text;`, wide];
    expect(forkOf(base, [add, wide], [before, wide], said)?.collisions).toHaveLength(1);
  });
});

describe('migrationFork: what a bare name finds', () => {
  const app = (name: string, ...columns: readonly string[]) =>
    table(name, ['id', ...columns], { schema: 'app', indexes: [index('i')] });
  const z = table('z');
  const base: Step = [
    'create table app.t (id text, slug text); create index i on app.t (id); create table z (id text);',
    schema(app('t', 'slug'), z),
  ];

  // With `app, public` on the search path it is the one there is; its own sidecar says so.
  test.each([
    ['alter table if exists t rename to u;', schema(app('u', 'slug'), z)],
    ['alter table if exists t drop column slug;', schema(app('t'), z)],
    ['drop table if exists t;', schema(z)],
    [
      'alter index if exists i rename to j;',
      schema({ ...app('t', 'slug'), indexes: [index('j')] }, z),
    ],
  ])('%s is of the one in another schema', (up, state) => {
    expect(forkOf(base, [up, state])).toBeUndefined();
  });

  // And with `public` alone it is none, and its own sidecar says that.
  test.each([
    'alter table if exists t rename to u;',
    'alter table if exists t drop column slug;',
    'alter table if exists t add column slug integer;',
    'drop table if exists t;',
  ])('%s is of none where nothing came of it', (up) => {
    expect(forkOf(base, [up, base[1]])).toBeUndefined();
    const left: Step = ['alter table app.t add column n text;', schema(app('t', 'n', 'slug'), z)];
    expect(forkOf(base, left, [up, base[1]])?.collisions).toEqual([]);
  });

  test('an index both branches drop: the second drop cannot run, and one that asks can', () => {
    const own = schema(table('t', ['id'], { schema: 'app' }), z);
    const drop: Step = ['drop index app.i;', own];
    const first: Step = [
      'create table app.t (id text); create table z (id text); create index i on app.t (id);',
      schema(app('t'), z),
    ];
    expect(forkOf(first, drop, drop)?.collisions).toEqual([
      {
        kind: 'table',
        is: 'index',
        table: 't',
        name: 'i',
        first: '2_m',
        again: '3_m',
        missing: true,
      },
    ]);
    expect(forkOf(first, drop, ['drop index if exists app.i;', own])).toBeUndefined();
  });
});

describe('migrationFork: a drop with `cascade`, and a rename in a statement', () => {
  const view = (name: string, body: string) => ({
    name,
    create: [`create view ${name} as ${body};`],
  });
  const v = view('v', 'select id, slug from posts');
  const w = view('w', 'select id from v');
  const k = view('k', 'select id from notes');
  const both = [table('posts', ['id', 'slug']), table('notes')];
  const base: Step = [
    `create table posts (id text, slug text); create table notes (id text); ${[v, w, k].map((each) => each.create[0]).join(' ')}`,
    { ...schema(...both), views: [k, v, w] },
  ];
  const [posts, notes] = both.map((each) => schema(each));

  test.each([
    ['drop table posts cascade;', { ...notes, views: [k] }],
    [
      'alter table posts drop column slug cascade;',
      { ...schema(table('posts'), table('notes')), views: [k] },
    ],
    ['drop view v cascade;', { ...schema(...both), views: [k] }],
    ['drop table posts, notes cascade;', schema()],
  ])('%s takes the views that read it, and those that read them', (up, state) => {
    expect(posts).toBeDefined();
    expect(forkOf(base, [up, state as SchemaDescription])).toBeUndefined();
  });

  test('`cascade` is of its own clause, and a column of the name is not one of another table', () => {
    const wide = [table('posts', ['a', 'b', 'id']), table('notes', ['a', 'id'])];
    const first: Step = [
      'create table posts (a text, b text, id text); create table notes (a text, id text);',
      schema(...wide),
    ];
    const right = (clauses: string, ...left: readonly string[]): Step => [
      `alter table posts ${clauses};`,
      schema(table('posts', left), table('notes', ['a', 'id'])),
    ];
    const reads = (body: string): Step => [
      `create view x as ${body};`,
      { ...schema(...wide), views: [view('x', body)] },
    ];
    const told = ['view x 2_m'];
    const both = right('drop a cascade, drop b restrict', 'id');
    expect(lostOf(first, reads('select b from posts'), both)).toEqual(told);
    expect(lostOf(first, reads('select a from posts'), both)).toEqual([]);
    expect(lostOf(first, reads('select * from posts'), both)).toEqual([]);
    expect(lostOf(first, reads('select a from notes'), both)).toEqual(told);
    // An alias, and what stands before a dot, is no reference.
    expect(lostOf(first, reads('select posts.b as a from posts'), both)).toEqual(told);
    const all: Step = ['drop table if exists app.notes cascade;', schema(...wide)];
    expect(lostOf(first, reads('select a from notes'), all)).toEqual(told);
  });

  // Asked on Postgres (`CASCADED`): it goes with a constraint only by a GROUP BY that leans on the key.
  test('a constraint that goes with `cascade` takes no view for the column of its name', () => {
    CASCADED.forEach(({ id }, at) => {
      expect([id, migrationFork(CASCADED.slice(0, at + 1))]).toEqual([id, undefined]);
    });
    const bare = table('posts', ['a', 'id']);
    const own = { ...bare, checks: [check('a', "a <> ''"), check('c', "id <> ''")] };
    const first: Step = [
      "create table posts (a text constraint a check (a <> ''), id text constraint c check (id <> ''));",
      schema(own),
    ];
    const right: Step = [
      'alter table posts drop constraint a cascade, drop constraint c cascade;',
      schema(bare),
    ];
    const reads = (body: string): Step => [
      `create view x as ${body};`,
      { ...schema(own), views: [view('x', body)] },
    ];
    for (const body of ['a from posts', 'posts.id as c from posts', '* from posts']) {
      expect([body, lostOf(first, reads(`select ${body}`), right)]).toEqual([body, ['view x 2_m']]);
    }
    // One with a GROUP BY is in doubt: it is not told, and the merge that something else asks for has it.
    const grouped = reads('select a, count(*) as n from posts group by a');
    expect(forkOf(first, grouped, right)).toBeUndefined();
    const more: Step = [
      'create table z (id text);',
      { ...schema(own, table('z')), ...{ views: grouped[1].views ?? [] } },
    ];
    const fork = forkOf(first, grouped, more, right);
    expect(fork?.lost.map(({ name }) => name)).toEqual(['z']);
    expect(fork?.merged.views?.map(({ name }) => name)).toEqual(['x']);
    // Made again later, it is not made twice.
    expect(
      forkOf(first, grouped, right, [
        grouped[0],
        { ...schema(bare), views: grouped[1].views ?? [] },
      ]),
    ).toBeUndefined();
  });

  test('a view that another branch made over another table stays, and is told', () => {
    const left = view('x', 'select id from notes');
    const more: Step = [`${left.create[0]}`, { ...schema(...both), views: [k, v, w, left] }];
    const own = { ...notes, views: [k] } as SchemaDescription;
    expect(lostOf(base, more, ['drop table posts cascade;', own])).toEqual(['view x 2_m']);
  });

  test('the name is changed where it stands, and not where a comment or a quoted name has the word', () => {
    const anew = (name: string) => [
      `create materialized view /* view note */ ${name} -- view it\n as select slug as id from posts;`,
      `create index "i on x" /* on y */ on only ${name} (id);`,
    ];
    const old = (name: string) => [`create materialized view ${name} as select id from posts;`];
    const held = (name: string, create: readonly string[]) => ({
      ...schema(table('posts', ['id', 'slug'])),
      views: [{ name, materialized: true as const, create }],
    });
    const fork = forkOf(
      [`create table posts (id text, slug text); ${old('v')[0]}`, held('v', old('v'))],
      [`drop materialized view v; ${anew('v').join(' ')}`, held('v', anew('v'))],
      ['alter materialized view v rename to "a b";', held('a b', old('"a b"'))],
    );
    expect(fork?.merged.views).toEqual(held('a b', anew('"a b"')).views);
  });

  test('a name in Unicode escapes is replaced with the clause that says how it is read', () => {
    for (const [create, now] of [
      [`create view U&"!0076" UESCAPE '!' as select 1`, 'create view "w" as select 1'],
      [`create view U&"\\0076" as select 1`, 'create view "w" as select 1'],
      [
        `create view app.u&"!0076" /* ! */ uescape '!' as select 1`,
        'create view app."w" as select 1',
      ],
    ] as const) {
      expect(withRelation(create, 'view', 'w')).toBe(now);
    }
  });

  test('an unnamed index is called after what it includes too', () => {
    const at = (...indexes: readonly string[]) =>
      schema(table('posts', ['id', 'slug'], { indexes: indexes.map((each) => index(each)) }));
    const make = 'create index on posts (id) include (slug);';
    const first: Step = ['create table posts (id text, slug text);', at()];
    const one = 'posts_id_slug_idx';
    const fork = forkOf(first, [make, at(one)], [make, at(one)]);
    expect(fork?.merged.tables[0]?.indexes.map(({ name }) => name)).toEqual([one, `${one}1`]);
  });
});
