// What two branches do to one name: a rename is judged against what the chain has built by then, and a
// sidecar that never saw it, or never saw a drop, brings the old name back in no form.

import { describe, expect, test } from 'bun:test';
import type { IndexDescription, SchemaDescription, TableDescription } from './introspect';
import { migrationForked } from './migration-errors';
import { type MigrationFork, migrationFork } from './migration-fork';
import { check, index, key, schema, step, table } from './migration-fork-fixture';
import type { Migration } from './migration-ledger';

/** Always the third: a branch that saw neither of the other two. */
const beside = (...tables: readonly TableDescription[]): Migration =>
  step('3_right', 'create table "betas" (id text);', schema(table('betas'), ...tables));

/** The merge, which is the whole repair: with it in the newest sidecar the chain is no fork. */
const mergedOf = (chain: readonly Migration[]): MigrationFork => {
  const fork = migrationFork(chain) ?? expect.unreachable('two branches are a fork');
  expect(fork.collisions).toEqual([]);
  const repaired = chain.map((each) =>
    each.id === fork.newest ? { ...each, snapshot: fork.merged } : each,
  );
  expect(migrationFork(repaired)).toBeUndefined();
  return fork;
};
const tableIn = (fork: MigrationFork, name: string): TableDescription | undefined =>
  fork.merged.tables.find((each) => each.name === name);
const namesOf = (items: readonly { readonly name: string }[] | undefined): readonly string[] =>
  (items ?? []).map((each) => each.name);

describe('migrationFork: a rename one branch wrote, and the sidecar of one that did not see it', () => {
  test('a foreign key goes on pointing at the table under its new name', () => {
    const notes = (to: string) => table('notes', ['id'], { foreignKeys: [key(to)] });
    const fork = mergedOf([
      step('1_a', 'create table "posts" (id text);', schema(notes('posts'), table('posts'))),
      step(
        '2_left',
        'alter table "posts" rename to "articles";',
        schema(table('articles'), notes('articles')),
      ),
      beside(notes('posts'), table('posts')),
    ]);
    expect(namesOf(fork.merged.tables)).toEqual(['articles', 'betas', 'notes']);
    expect(tableIn(fork, 'notes')?.foreignKeys).toEqual([key('articles')]);
  });

  test('a constraint does not come back under the name it had', () => {
    const notes = (own: string, fkey: string) =>
      table('notes', ['id'], { checks: [check(own)], foreignKeys: [key('posts', fkey)] });
    const fork = mergedOf([
      step('1_a', 'create table "posts" (id text);', schema(notes('c', 'k'), table('posts'))),
      step(
        '2_left',
        'alter table "notes" rename constraint "c" to "kept"; alter table "notes" rename constraint "k" to "key";',
        schema(notes('kept', 'key'), table('posts')),
      ),
      beside(notes('c', 'k'), table('posts')),
    ]);
    expect(namesOf(tableIn(fork, 'notes')?.checks)).toEqual(['kept']);
    expect(namesOf(tableIn(fork, 'notes')?.foreignKeys)).toEqual(['key']);
  });

  test('an index that only has the name of a constraint is not renamed or dropped with it', () => {
    const posts = (own: readonly string[], indexes: readonly IndexDescription[]) =>
      table('posts', ['id'], {
        indexes,
        ...(own.length === 0 ? {} : { checks: own.map((name) => check(name)) }),
      });
    const first = step(
      '1_a',
      'create table "posts" (id text);',
      schema(posts(['c'], [index('c')])),
    );
    for (const [up, own] of [
      ['alter table "posts" rename constraint "c" to "kept";', ['kept']],
      ['alter table "posts" drop constraint "c";', []],
    ] as const) {
      // In a straight line nothing is lost of it, and nothing is made up.
      expect(
        migrationFork([first, step('2_b', up, schema(posts(own, [index('c')])))]),
      ).toBeUndefined();
      const left = step('2_left', `${up} select 1;`, schema(posts(own, [index('c')])));
      const fork = mergedOf([first, left, beside(posts(['c'], [index('c')]))]);
      expect(namesOf(tableIn(fork, 'posts')?.checks)).toEqual([...own]);
      expect(namesOf(tableIn(fork, 'posts')?.indexes)).toEqual(['c']);
    }
    // Nor where no sidecar has the constraint.
    const bare = schema(posts([], [index('c')]));
    for (const up of ['rename constraint "c" to "kept"', 'drop constraint "c"']) {
      const chain = [
        step('1_a', 'create table "posts" (id text);', bare),
        step('2_b', `alter table "posts" ${up};`, bare),
      ];
      expect([up, migrationFork(chain)]).toEqual([up, undefined]);
    }
    // The one behind a UNIQUE goes with it.
    const backed = posts([], [index('u', { unique: true })]);
    const renamed = posts([], [index('kept', { unique: true })]);
    const fork = mergedOf([
      step('1_a', 'create table "posts" (id text);', schema(backed)),
      step('2_left', 'alter table "posts" rename constraint "u" to "kept";', schema(renamed)),
      beside(backed),
    ]);
    expect(namesOf(tableIn(fork, 'posts')?.indexes)).toEqual(['kept']);
  });

  test('what one branch renamed in a table follows it when another renames the table', () => {
    const own = (name: string, column: string, rule: string) =>
      table(name, ['id', column], { checks: [check(rule, `${column} <> ''`)] });
    const fork = mergedOf([
      step('1_a', 'create table "posts" (id text);', schema(own('posts', 'title', 'c'))),
      step(
        '2_left',
        'alter table "posts" rename column "title" to "headline"; alter table "posts" rename constraint "c" to "kept";',
        schema(own('posts', 'headline', 'kept')),
      ),
      step(
        '3_right',
        'alter table "posts" rename to "articles";',
        schema(own('articles', 'title', 'c')),
      ),
    ]);
    expect(namesOf(fork.merged.tables)).toEqual(['articles']);
    expect(namesOf(tableIn(fork, 'articles')?.columns)).toEqual(['headline', 'id']);
    expect(tableIn(fork, 'articles')?.checks).toEqual([check('kept', `headline <> ''`)]);
  });

  test('a new thing under the old name is not mixed with the one that had it', () => {
    const fork = mergedOf([
      step(
        '1_a',
        'create table "posts" (id text, title text);',
        schema(table('notes', ['id', 'body']), table('posts', ['id', 'title'])),
      ),
      step(
        '2_left',
        `alter table "posts" rename to "drafts"; alter table "drafts" rename to "articles";
         create table "posts" (slug text);
         alter table "notes" rename column "body" to "text"; alter table "notes" add column "body" text;`,
        schema(
          table('articles', ['id', 'title']),
          table('notes', ['body', 'id', 'text']),
          table('posts', ['slug']),
        ),
      ),
      beside(
        table('notes', ['id', 'body'], { checks: [check('notes_body_check', `body <> ''`)] }),
        table('posts', ['id', 'title']),
      ),
    ]);
    expect(namesOf(tableIn(fork, 'articles')?.columns)).toEqual(['id', 'title']);
    expect(namesOf(tableIn(fork, 'posts')?.columns)).toEqual(['slug']);
    // Of the old `body`, which is `text` now: the new one has no such rule.
    expect(tableIn(fork, 'notes')?.checks).toBeUndefined();
  });
});

describe('migrationFork: a rename that cannot run', () => {
  const posts = (...columns: readonly string[]) => table('posts', ['id', ...columns]);
  const first = step(
    '1_a',
    'create table "posts" (id text, title text);',
    schema(table('posts', ['id', 'title'], { checks: [check('c')], indexes: [index('i')] })),
  );
  const own = (name: string, columns: readonly string[], rule: string, on = 'i') =>
    table(name, columns, { checks: [check(rule)], indexes: [index(on)] });

  test.each([
    [
      'column',
      'title',
      'alter table "posts" rename column "title" to "headline";',
      schema(own('posts', ['headline', 'id'], 'c')),
      'alter table "posts" rename column "title" to "subject";',
      schema(own('posts', ['id', 'subject'], 'c')),
    ],
    [
      'table',
      'posts',
      'alter table "posts" rename to "articles";',
      schema(own('articles', ['id', 'title'], 'c')),
      'alter table "posts" rename to "stories";',
      schema(own('stories', ['id', 'title'], 'c')),
    ],
    [
      'constraint',
      'c',
      'alter table "posts" rename constraint "c" to "kept";',
      schema(own('posts', ['id', 'title'], 'kept')),
      'alter table "posts" rename constraint "c" to "other";',
      schema(own('posts', ['id', 'title'], 'other')),
    ],
    [
      'index',
      'i',
      'alter index "i" rename to "one";',
      schema(own('posts', ['id', 'title'], 'c', 'one')),
      'alter index if exists "none" rename to "x"; alter index "i" rename to "two";',
      schema(own('posts', ['id', 'title'], 'c', 'two')),
    ],
    [
      'column',
      'title',
      'alter table "posts" drop column "title";',
      schema(own('posts', ['id'], 'c')),
      'alter table "posts" rename "title" to "subject";',
      schema(own('posts', ['id', 'subject'], 'c')),
    ],
    [
      'table',
      'posts',
      'alter table "posts" rename to "articles";',
      schema(own('articles', ['id', 'title'], 'c')),
      'alter table "posts" add column "note" text; alter table "posts" alter column "note" set not null;',
      schema(own('posts', ['id', 'note', 'title'], 'c')),
    ],
  ] as const)(
    'because another branch took the %s "%s" away: both are named, once',
    (kind, name, left, leftState, right, rightState) => {
      const fork = migrationFork([
        first,
        step('2_left', left, leftState),
        step('3_right', right, rightState),
      ]);
      expect(fork?.collisions).toEqual([
        {
          ...(kind === 'constraint'
            ? { kind: 'column', is: kind }
            : kind === 'index'
              ? { kind: 'table', is: kind }
              : { kind }),
          table: 'posts',
          name,
          first: '2_left',
          again: '3_right',
          missing: true,
        },
      ]);
      const error = migrationForked(fork ?? expect.unreachable('a fork'));
      expect(error.cause).toContain(`3_right needs ${kind} "`);
      expect(error.cause).toContain('2_left dropped or renamed');
      expect(error.fix).toContain('3_right needs what 2_left took away');
      expect(error.fix).not.toContain('repeats');
    },
  );

  test('a guarded statement runs all the same, and one that takes away twice does not', () => {
    const left = step('2_left', 'drop table "posts";', schema());
    const none = schema(table('betas'));
    for (const up of [
      'alter table if exists "posts" drop column "title"',
      'drop table if exists posts',
    ]) {
      const right = step('3_right', `create table "betas" (id text); ${up};`, none);
      expect(migrationFork([first, left, right])).toBeUndefined();
    }
    const again = step('3_right', 'create table "betas" (id text); drop table "posts";', none);
    expect(migrationFork([first, left, again])?.collisions).toEqual([
      {
        kind: 'table',
        table: 'posts',
        name: 'posts',
        first: '2_left',
        again: '3_right',
        missing: true,
      },
    ]);
  });

  test('because another branch has the new name, whatever has it in that namespace', () => {
    const indexed = (name: string) => table('notes', ['id'], { indexes: [index(name)] });
    const rename = step(
      '3_right',
      'alter table "posts" rename to "articles";',
      schema(own('articles', ['id', 'title'], 'c')),
    );
    const collisionsOf = (...chain: readonly Migration[]) => migrationFork(chain)?.collisions;
    expect(
      collisionsOf(
        first,
        step(
          '2_left',
          'create table "articles" (id text);',
          schema(table('articles'), posts('title')),
        ),
        rename,
      ),
    ).toEqual([
      { kind: 'table', table: 'articles', name: 'articles', first: '2_left', again: '3_right' },
    ]);
    expect(
      collisionsOf(
        first,
        step(
          '2_left',
          'create table "notes" (id text); create index "articles" on "notes" (id);',
          schema(indexed('articles'), posts('title')),
        ),
        rename,
      ),
    ).toEqual([
      {
        kind: 'table',
        is: 'index',
        table: 'notes',
        name: 'articles',
        first: '2_left',
        again: '3_right',
      },
    ]);
    expect(
      collisionsOf(
        first,
        step('2_left', 'create view "articles" as select 1;', {
          ...schema(posts('title')),
          views: [{ name: 'articles', create: ['create view "articles" as select 1;'] }],
        }),
        rename,
      ),
    ).toEqual([
      {
        kind: 'table',
        is: 'view',
        table: 'articles',
        name: 'articles',
        first: '2_left',
        again: '3_right',
      },
    ]);
    // A constraint's name is its table's: another table may have it, and this one may not.
    const added = (of: string, rule: string) =>
      step(
        '2_left',
        `alter table "${of}" add constraint "${rule}" check (id is not null);`,
        schema(table('notes', ['id'], of === 'notes' ? { checks: [check(rule)] } : {}), {
          ...posts('title'),
          checks: of === 'notes' ? [check('c')] : [check('c'), check(rule)],
        }),
      );
    const both = step(
      '1_a',
      'create table "posts" (id text); create table "notes" (id text);',
      schema(table('notes'), own('posts', ['id', 'title'], 'c')),
    );
    const named = step(
      '3_right',
      'alter table "posts" rename constraint "c" to "kept";',
      schema(table('notes'), own('posts', ['id', 'title'], 'kept')),
    );
    expect(collisionsOf(both, added('notes', 'kept'), named)).toEqual([]);
    expect(collisionsOf(both, added('posts', 'kept'), named)).toEqual([
      {
        kind: 'column',
        is: 'check',
        table: 'posts',
        name: 'kept',
        first: '2_left',
        again: '3_right',
      },
    ]);
  });
});

describe('migrationFork: what the chain holds is not overwritten by a sidecar that is behind', () => {
  const unique = { unique: true } as const;
  test('a constraint, a key or a view that one branch dropped stays dropped, and is told', () => {
    const view = { name: 'v', create: ['create view "v" as select 1;'] };
    const old = table('notes', ['id'], {
      checks: [check('c')],
      foreignKeys: [key('posts')],
      indexes: [index('u', unique)],
    });
    const fork = mergedOf([
      step('1_a', 'create table "notes" (id text);', {
        ...schema(old, table('posts')),
        views: [view],
      }),
      step(
        '2_left',
        `drop view "v"; alter table "notes" drop constraint "c", drop constraint "notes_id_fkey";
         alter table "notes" drop constraint "u";`,
        schema(table('notes'), table('posts')),
      ),
      {
        ...beside(old, table('posts')),
        snapshot: { ...schema(table('betas'), old, table('posts')), views: [view] },
      },
    ]);
    expect(tableIn(fork, 'notes')).toEqual(table('notes'));
    expect(fork.merged.views).toBeUndefined();
    expect(fork.stale.map(({ is, name, droppedBy }) => [is, name, droppedBy])).toEqual([
      ['constraint', 'c', '2_left'],
      ['constraint', 'notes_id_fkey', '2_left'],
      ['view', 'v', '2_left'],
    ]);
    expect(fork.staleIndexes?.map(({ name }) => name)).toEqual(['u']);
  });

  test('a key onto what one branch dropped with `cascade` goes with that', () => {
    const notes = (...keys: readonly ReturnType<typeof key>[]) =>
      table('notes', ['id'], { foreignKeys: keys });
    const old = schema(notes(key('posts')), table('posts', ['id', 'slug']));
    for (const [up, ...rest] of [
      ['drop table "posts" cascade;'],
      ['alter table "posts" drop column "id" cascade;', table('posts', ['slug'])],
    ] as const) {
      const chain = [
        step('1_a', 'create table "posts" (id text, slug text);', old),
        step('2_left', up, schema(notes(), ...rest)),
      ];
      expect([up, migrationFork(chain)]).toEqual([up, undefined]);
      const fork = mergedOf([...chain, beside(...old.tables)]);
      expect(tableIn(fork, 'notes')?.foreignKeys).toEqual([]);
    }
  });

  test('what one branch wrote anew under the same name is what the merge holds', () => {
    const notes = (anew: boolean) =>
      table('notes', ['id', 'org'], {
        primaryKey: anew ? ['id', 'org'] : ['id'],
        foreignKeys: [key('posts', 'k', anew ? 'cascade' : null)],
        indexes: [index('i', anew ? { columns: ['org'] } : {})],
      });
    const view = (anew: boolean) => ({
      name: 'v',
      create: [`create view "v" as select ${anew ? 'org' : 'id'} from notes;`],
    });
    const state = (anew: boolean, ...more: readonly TableDescription[]): SchemaDescription => ({
      ...schema(...more, notes(anew), table('posts')),
      views: [view(anew)],
    });
    const chain = [
      step('1_a', 'create table "notes" (id text, org text);', state(false)),
      step(
        '2_left',
        `create table "extra" (id text); drop view "v"; alter table "notes" drop constraint "notes_pkey"; alter table "notes" add primary key (id, org);
         alter table "notes" drop constraint "k"; alter table "notes" add constraint "k" foreign key (id) references "posts" (id) on delete cascade;
         drop index "i"; create index "i" on "notes" (org); create view "v" as select org from notes;`,
        state(true, table('extra')),
      ),
    ];
    expect(migrationFork(chain)).toBeUndefined();
    const fork = mergedOf([
      ...chain,
      step('3_right', 'create table "betas" (id text);', state(false, table('betas'))),
    ]);
    expect(tableIn(fork, 'notes')).toEqual(notes(true));
    expect(fork.merged.views).toEqual([view(true)]);
  });
});
