// A column renamed in an entity, as `x db gen` answers it: what it asks, what it prints, and that
// every line it prints is a line that works. `column-rename-fixture.ts` runs the SQL on a server.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { destructiveStatements } from './destructive';
import { declaredSchema } from './drift';
import type { EntityDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import type { SchemaDescription } from './introspect';
import { migrationFork } from './migration-fork';
import type { Migration } from './migration-ledger';
import { rollingUnsafeStatements } from './rolling';
import { migrationRollingUnsafe } from './rolling-errors';
import { AT, tableOf, textColumn, uuidColumn } from './rolling-fixture';
import { ungeneratableStatements } from './ungeneratable';

interface Asked {
  readonly before: readonly EntityDescriptionLike[];
  readonly after: readonly EntityDescriptionLike[];
  readonly name: string;
  readonly rollingUnsafe?: boolean;
  readonly allowDestructive?: boolean;
  /** What the migrations declare, where `before` alone does not say it. */
  readonly current?: SchemaDescription | undefined;
}

const gen = ({ before, after, ...rest }: Asked): GeneratedMigration =>
  generateMigration({ entities: after, current: snapshotOf(before), now: AT, ...rest });

const refused = (asked: Asked): UltimateError => {
  try {
    gen(asked);
  } catch (error) {
    if (error instanceof UltimateError) return error;
    throw error;
  }
  return expect.unreachable('expected a refusal');
};

const required = { notNull: true };
const posts = (...names: readonly string[]): EntityDescriptionLike =>
  tableOf(
    'posts',
    names.map((name) => textColumn(name, required)),
  );
const RENAME = 'rename title to headline';
const asked = { before: [posts('title')], after: [posts('headline')], name: RENAME };

/** Every `x db gen …` command in a printed line, as the migration's name and its two flags. */
const printedRuns = (fix: string) =>
  [...fix.matchAll(/x db gen "([^"]+)"((?: --[a-z-]+)*)/g)].map(([, name = '', flags = '']) => ({
    name,
    ...(flags.includes('--rolling-unsafe') ? { rollingUnsafe: true } : {}),
    ...(flags.includes('--allow-destructive') ? { allowDestructive: true } : {}),
  }));

describe('unit · a column that left while one of its type arrived', () => {
  test('is asked about, never guessed, whatever the flags', () => {
    for (const flags of [
      {},
      { allowDestructive: true },
      { rollingUnsafe: true },
      { allowDestructive: true, rollingUnsafe: true },
    ]) {
      const error = refused({ ...asked, name: 'new wording', ...flags });
      expect(error.cause).toContain('"title"');
      expect(error.cause).toContain('"headline"');
      expect(error.cause).toContain('renamed');
      expect(error.fix).toContain("column('title')");
      expect(error.fix).toContain('x db gen "rename title to headline" --rolling-unsafe');
      expect(error.fix).toContain('x db gen "drop title"');
    }
  });

  test('nothing the question or the rename prints can delete a value', () => {
    for (const name of ['new wording', RENAME]) {
      const { fix } = refused({ ...asked, name });
      expect(fix).not.toContain('--allow-destructive');
      expect(fix).not.toContain('retired');
      const runs = printedRuns(fix);
      expect(runs.length).toBeGreaterThan(0);
      for (const run of runs) {
        if (run.name.startsWith('drop')) continue;
        expect(destructiveStatements(gen({ ...asked, ...run }).up)).toEqual([]);
      }
    }
  });

  test('the code of a state that already had one does not change', () => {
    const name = 'new wording';
    expect(refused({ ...asked, name }).code).toBe('X_MIGRATION_ROLLING_UNSAFE');
    expect(refused({ ...asked, name, rollingUnsafe: true }).code).toBe('X_MIGRATION_IRREVERSIBLE');
  });

  test('the name that says rename, without the flag, prints the two routes that keep the values', () => {
    const error = refused(asked);
    expect(error.code).toBe('X_MIGRATION_ROLLING_UNSAFE');
    expect(error.cause).toContain('still running the previous release');
    expect(error.fix).toContain("column('title')");
    expect(error.fix).toContain('x db gen "rename title to headline" --rolling-unsafe');
    expect(error.fix).not.toContain('drop');
  });

  test('the first route it prints leaves nothing to migrate', () => {
    // `headline: text().column('title')` describes the physical column under the new property.
    const kept = tableOf('posts', [textColumn('title', { property: 'headline', ...required })]);
    expect(gen({ ...asked, after: [kept] }).up).toBe('');
  });

  test('a name that says drop is an answer too, and gets the drop its own refusal', () => {
    const drop = refused({ ...asked, name: 'drop title' });
    expect(drop.code).toBe('X_MIGRATION_ROLLING_UNSAFE');
    expect(drop.fix).toContain('retired');
    const flags = { allowDestructive: true, rollingUnsafe: true };
    const { up } = gen({ ...asked, name: 'drop title', ...flags });
    expect(up).toContain('drop column "title"');
  });

  test('a drop asked for beside such a column still opens with the rename', () => {
    // `x verify` prints `x db gen "drop title"` for any column that left: its reader renamed one.
    for (const rollingUnsafe of [false, true]) {
      const { fix } = refused({ ...asked, name: 'drop title', rollingUnsafe });
      const [first] = printedRuns(fix);
      expect(first?.name).toBe('rename title to headline');
      expect(first?.allowDestructive).toBeUndefined();
      // As printed it is not refused for the flag it needs, and it says who may give that.
      expect(gen({ ...asked, ...first }).up).toContain('rename column "title" to "headline"');
      expect(fix.includes(".column('title')")).toBe(!rollingUnsafe);
      expect(fix).toContain('rename title');
      expect(fix.indexOf('--allow-destructive')).toBeGreaterThan(fix.indexOf('rename title'));
    }
    const several = refused({ ...asked, after: [posts('headline', 'body')], name: 'drop title' });
    expect(several.fix).toStartWith('x db gen "rename title to <column>"');
    const alone = refused({ ...asked, after: [posts()], name: 'drop title' });
    expect(alone.fix).not.toContain('rename');
  });

  test('is not asked where no rename is possible', () => {
    const flags = { allowDestructive: true, rollingUnsafe: true, name: 'x' };
    const cases: readonly (readonly [EntityDescriptionLike, EntityDescriptionLike])[] = [
      // Another type, and a column the database computes.
      [posts('title'), tableOf('posts', [uuidColumn('owner_id')])],
      [posts('title'), tableOf('posts', [textColumn('slug', { generated: "'x'" })])],
      // Nothing arrives.
      [posts('title'), posts()],
    ];
    for (const [before, after] of cases) {
      expect(gen({ before: [before], after: [after], ...flags }).up).toContain(
        'drop column "title"',
      );
    }
    // Retired is an answer the entity already gave: the new column beside it is a new column.
    const retiring = tableOf('posts', [textColumn('headline')], { retired: ['title'] });
    const nullable = tableOf('posts', [textColumn('title')]);
    expect(gen({ before: [nullable], after: [retiring], name: 'x' }).up).toContain('-- retires');
  });

  test('two columns that could each be the other are never paired by the framework', () => {
    const { fix } = refused({
      before: [posts('title', 'body')],
      after: [posts('headline', 'content')],
      name: 'x',
      rollingUnsafe: true,
    });
    expect(fix).toContain('rename body to <headline or content>, title to <headline or content>');
    expect(printedRuns(fix)[0]?.rollingUnsafe).toBe(true);
    // Pasted as it stands it answers nothing: the placeholder is no column.
    const [run] = printedRuns(fix);
    const again = refused({
      before: [posts('title', 'body')],
      after: [posts('headline', 'content')],
      name: run?.name ?? '',
      rollingUnsafe: true,
    });
    expect(again.code).toBe('X_MIGRATION_IRREVERSIBLE');
  });

  test('one new column that either of two could be is not given to the first', () => {
    const two = { before: [posts('title', 'body')], after: [posts('headline')] };
    const { fix } = refused({ ...two, name: 'x' });
    expect(fix).toContain('rename body to <headline>, title to <headline>');
    // Answered in full, one of the two is the rename and the other the drop its author asked for.
    const flags = { rollingUnsafe: true, allowDestructive: true };
    const { up } = gen({ ...two, ...flags, name: 'rename title to headline, drop body' });
    expect(up.split('\n')).toEqual([
      'alter table "posts" rename column "title" to "headline";',
      'alter table "posts" drop column "body";',
    ]);
  });

  test('one answer holds every open question, across columns and tables', () => {
    const before = [posts('title'), tableOf('notes', [uuidColumn('author_id'), textColumn('t')])];
    const after = [posts('headline'), tableOf('notes', [uuidColumn('owner_id'), textColumn('u')])];
    const { fix } = refused({ before, after, name: RENAME });
    const run = printedRuns(fix).find((each) => each.rollingUnsafe === true);
    expect(run?.name).toBe('rename title to headline, author_id to owner_id, t to u');
    const { up } = gen({ before, after, name: '', ...run });
    expect(up.split('\n').filter((line) => line.includes('rename column')).length).toBe(3);
  });

  test('a money column is one property, so the line names its base', () => {
    const money = (base: string): EntityDescriptionLike =>
      tableOf('orders', [
        textColumn(`${base}_minor`, { property: base, kind: 'bigint', ...required }),
        textColumn(`${base}_currency`, { property: base, kind: 'char', ...required }),
        textColumn(`${base}_scale`, { property: base, kind: 'integer' }),
      ]);
    const { fix } = refused({ before: [money('price')], after: [money('cost')], name: 'x' });
    expect(fix.match(/\.column\(/g)?.length).toBe(1);
    expect(fix).toContain("column('price')");
    expect(fix).toContain(
      'rename price_currency to cost_currency, price_minor to cost_minor, price_scale to cost_scale',
    );
  });
});

describe('unit · the rename x db gen writes', () => {
  const run = { rollingUnsafe: true } as const;

  test('is one statement, marked for the rail, that loses nothing in either direction', () => {
    const migration = gen({ ...asked, ...run });
    expect(migration.up).toBe('alter table "posts" rename column "title" to "headline";');
    expect(migration.down).toBe('alter table "posts" rename column "headline" to "title";');
    expect(migration.destructive).toBe(false);
    expect(migration.rollingUnsafe).toBe(true);
    expect(migration.followUp).toBeUndefined();
    expect(migration.required).toBeUndefined();
    expect(ungeneratableStatements(migration.up)).toEqual([]);
    expect(rollingUnsafeStatements(migration.up).map((each) => each.kind)).toEqual([
      'rename-column',
    ]);
    expect(migration.snapshot).toEqual(snapshotOf(asked.after));
  });

  test('--allow-destructive beside it is not consent to a drop nobody needs', () => {
    expect(gen({ ...asked, ...run, allowDestructive: true }).up).not.toContain('drop');
  });

  test('reads the name in any case and spacing, and nothing looser', () => {
    for (const name of ['Rename  title TO headline', ' rename title to headline ']) {
      expect(gen({ ...asked, ...run, name }).up).toContain('rename column');
    }
    for (const name of ['rename title', 'title to headline', 'rename title to headline for seo']) {
      expect(refused({ ...asked, ...run, name }).code).toBe('X_MIGRATION_IRREVERSIBLE');
    }
  });

  test('indexes, keys and checks named after the column take the new name, unbuilt', () => {
    const table = (column: string): EntityDescriptionLike =>
      tableOf(
        'posts',
        [
          uuidColumn(column, {
            references: 'orgs.id',
            unique: true,
            check: `"${column}" <> '${'0'.repeat(8)}-0000-0000-0000-000000000000'`,
          }),
        ],
        {
          indexes: [
            {
              name: `posts_${column}_key`,
              columns: [column],
              unique: true,
              where: null,
              order: null,
            },
            {
              name: 'posts_live_idx',
              columns: ['id'],
              unique: false,
              where: `${column} is not null and 'org_id' <> ''`,
              order: null,
            },
          ],
        },
      );
    const migration = gen({
      before: [tableOf('orgs'), table('org_id')],
      after: [tableOf('orgs'), table('account_id')],
      name: 'rename org_id to account_id',
      ...run,
    });
    expect(migration.up.split('\n').filter((line) => !line.startsWith('--'))).toEqual([
      'alter table "posts" rename column "org_id" to "account_id";',
      'alter index "posts_org_id_key" rename to "posts_account_id_key";',
      'alter table "posts" rename constraint "posts_org_id_check" to "posts_account_id_check";',
      'alter table "posts" rename constraint "posts_org_id_fkey" to "posts_account_id_fkey";',
    ]);
    // The predicate is the same one: its column followed, and `'org_id'` in it is data and did not.
    expect(migration.followUp).toBeUndefined();
    expect(ungeneratableStatements(migration.up)).toEqual([]);
  });

  test('a column computed from another part of a date is written, whatever is renamed beside it', () => {
    const dated = (part: string): EntityDescriptionLike =>
      tableOf('posts', [
        textColumn(part),
        textColumn('at', { kind: 'timestamp' }),
        textColumn('part', { kind: 'integer', generated: `extract(${part} from at)::integer` }),
      ]);
    const { up } = gen({
      before: [dated('year')],
      after: [dated('month')],
      name: 'rename year to month',
      rollingUnsafe: true,
    });
    expect(up).toContain('rename column "year" to "month"');
    expect(up).toContain('extract(month from at)');
  });

  test('a CHECK that calls another function now is written, though the columns are named like both', () => {
    const cased = (column: string): EntityDescriptionLike =>
      tableOf('posts', [
        textColumn('title', { check: `title = "${column}"(title)` }),
        textColumn(column),
      ]);
    const { up } = gen({
      before: [cased('lower')],
      after: [cased('upper')],
      name: 'rename lower to upper',
      rollingUnsafe: true,
    });
    expect(up).toContain('rename column "lower" to "upper"');
    expect(up).toContain('check (title = "upper"(title))');
  });

  test('what else moved in the entity is the ordinary diff, on the new name', () => {
    const migration = gen({
      ...asked,
      ...run,
      after: [tableOf('posts', [textColumn('headline'), textColumn('body')])],
    });
    expect(migration.up.split('\n')).toEqual([
      'alter table "posts" rename column "title" to "headline";',
      'alter table "posts" alter column "headline" drop not null;',
      'alter table "posts" add column "body" text;',
    ]);
    // Last in `down`, so every statement before it finds the column under the new name.
    expect(migration.down.split('\n').at(-1)).toBe(
      'alter table "posts" rename column "headline" to "title";',
    );
  });
});

describe('unit · a rename on one of two merged branches', () => {
  /** `posts` with one text column, an index and a CHECK named after it, and maybe one more column. */
  const one = (column: string, more: readonly string[] = []): EntityDescriptionLike =>
    tableOf(
      'posts',
      [textColumn(column, { check: `"${column}" <> ''` }), ...more.map((name) => textColumn(name))],
      {
        indexes: [
          {
            name: `posts_${column}_idx`,
            columns: [column],
            unique: false,
            where: null,
            order: null,
          },
        ],
      },
    );
  const file = (options: Parameters<typeof generateMigration>[0], day: number): Migration => {
    const { id, name, up, down, snapshot } = generateMigration({
      ...options,
      now: new Date(Date.UTC(2026, 0, day)),
    });
    return { id, name, up, down, snapshot };
  };
  const base = file({ entities: [one('title')], name: 'initial' }, 1);
  const current = declaredSchema([base]);

  for (const [what, after, name] of [
    ['renamed', one('headline', ['body']), RENAME],
    ['dropped', tableOf('posts', [textColumn('body')]), 'drop title'],
  ] as const) {
    test(`what hung off the ${what} column is not taken back from the other branch`, () => {
      const kept = what === 'renamed' ? one('headline') : tableOf('posts');
      const flags = { allowDestructive: true, rollingUnsafe: true };
      const left = file({ entities: [kept], current, name, ...flags }, 2);
      const right = file({ entities: [one('title', ['body'])], current, name: 'body' }, 3);
      expect(migrationFork([base, left])).toBeUndefined();
      const merged = migrationFork([base, left, right])?.merged;
      expect(merged).toEqual(snapshotOf([after]));
      expect(gen({ before: [], after: [after], name: 'next', current: merged }).up).toBe('');
    });
  }
});

describe('unit · a name that says rename over a change that is none', () => {
  const run = { rollingUnsafe: true, allowDestructive: true } as const;
  const cases: Readonly<Record<string, readonly [EntityDescriptionLike, string, string]>> = {
    'another type': [
      tableOf('posts', [uuidColumn('headline')]),
      'changes no type',
      'x db gen "rename title to headline" --rolling-unsafe',
    ],
    'a retired old name': [
      tableOf('posts', [textColumn('headline')], { retired: ['title'] }),
      'retired',
      'retired: []',
    ],
    'a new name the entity does not declare': [
      posts('strapline'),
      'no new column "headline"',
      'x db gen "rename title to',
    ],
  };
  for (const [what, [after, cause, fix]] of Object.entries(cases)) {
    test(`${what} is refused with both flags, never carried out as a drop`, () => {
      const error = refused({ ...asked, ...run, after: [after] });
      expect(error.cause).toContain(cause);
      expect(error.fix).toContain(fix);
      expect(error.fix).not.toContain('--allow-destructive');
    });
  }

  test('a column the table already had is not the new name of another', () => {
    const error = refused({ ...asked, ...run, before: [posts('title', 'headline')] });
    expect(error.cause).toContain('no new column "headline"');
  });

  test('a name about nothing that leaves is only a name', () => {
    const before = [posts('title')];
    const after = [posts('title', 'headline')];
    expect(gen({ before, after, name: RENAME }).up).toContain('add column "headline"');
  });
});

describe('unit · the older refusals beside it', () => {
  test('each drop refusal prints a run that is not refused for the reason just answered', () => {
    const drop = { before: [posts('title')], after: [posts()], name: 'drop title' };
    const first = printedRuns(refused(drop).fix).find((run) => run.rollingUnsafe === true);
    expect(first).toEqual({ name: 'drop title', rollingUnsafe: true, allowDestructive: true });
    const [second] = printedRuns(refused({ ...drop, rollingUnsafe: true }).fix);
    expect(gen({ ...drop, ...second }).up).toContain('drop column "title"');
  });

  test('a required column dropped on purpose is told to relax it first, in the first message', () => {
    const drop = (column: EntityDescriptionLike) =>
      refused({ before: [column], after: [posts()], name: 'x' }).fix;
    const needed = drop(posts('title'));
    expect(needed.indexOf('.nullable()')).toBeGreaterThanOrEqual(0);
    expect(needed.indexOf('.nullable()')).toBeLessThan(needed.indexOf('retired:'));
    expect(drop(tableOf('posts', [textColumn('title')]))).not.toContain('.nullable()');
  });

  test('a key column keeps its type and leaves the key before it is optional', () => {
    const keyed = (key: string): EntityDescriptionLike => ({
      ...tableOf('posts', [uuidColumn('legacy_id')]),
      primaryKey: [key],
    });
    const { cause, fix = '' } = refused({
      before: [keyed('legacy_id')],
      after: [posts()],
      name: 'x',
    });
    expect(cause).toContain('it is in the primary key');
    expect(fix).not.toContain('text()');
    const steps = [
      '.primaryKey()',
      'the uuid column it was',
      '.nullable()',
      "retired: ['legacy_id']",
    ];
    const at = steps.map((step) => fix.indexOf(step));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // The same path from the refusal of `retired`, which prints no type of its own either.
    const retiring = { ...posts(), retired: ['legacy_id'] };
    expect(refused({ before: [keyed('legacy_id')], after: [retiring], name: 'x' }).fix).toStartWith(
      '.primaryKey()',
    );
  });

  test('a rename written by hand is not answered with a drop', () => {
    const judged = (sql: string): string => {
      const [first] = rollingUnsafeStatements(sql);
      if (first === undefined) return expect.unreachable('the rail did not see it');
      return migrationRollingUnsafe('packages/db/migrations/1_x.sql', first).fix ?? '';
    };
    const column = judged('alter table "posts" rename column "title" to "headline";');
    expect(column).toContain("column('title')");
    const table = judged('alter table "posts" rename to "articles";');
    expect(table).toContain("table: 'posts'");
    for (const fix of [column, table]) {
      expect(fix).not.toContain('--allow-destructive');
      expect(fix).toContain('-- rolling-unsafe: true');
      // The file may hold more than the rename: what goes with it is written again.
      expect(fix).toContain('pending on every database, delete it and run x db gen');
    }
    expect(judged('alter table "posts" drop column "title";')).toContain('retired');
  });
});
