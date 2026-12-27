// What a migration's name answers for and what it leaves open (`rename-answer.ts`): an answer given
// once stays in every line printed after it, a slip is told, and two tables are told apart.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import type { EntityDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import { AT, tableOf, textColumn, uuidColumn } from './rolling-fixture';

interface Asked {
  readonly before: readonly EntityDescriptionLike[];
  readonly after: readonly EntityDescriptionLike[];
  readonly name: string;
  readonly rollingUnsafe?: boolean;
  readonly allowDestructive?: boolean;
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

/** Every `x db gen …` command in a printed line, as the migration's name and its two flags. */
const printedRuns = (fix: string) =>
  [...fix.matchAll(/x db gen "([^"]+)"((?: --[a-z-]+)*)/g)].map(([, name = '', flags = '']) => ({
    name,
    ...(flags.includes('--rolling-unsafe') ? { rollingUnsafe: true } : {}),
    ...(flags.includes('--allow-destructive') ? { allowDestructive: true } : {}),
  }));

describe('unit · the answer a migration`s name gives', () => {
  test('what was answered already stays in every line it prints', () => {
    const before = [posts('title', 'body', 'note')];
    const after = [posts('headline', 'content')];
    const answer = (name: string) =>
      printedRuns(refused({ before, after, name, rollingUnsafe: true }).fix);
    const [kept, dropped] = answer('rename title to headline, drop note');
    expect(kept?.name).toBe('rename title to headline, body to content, drop note');
    expect(dropped).toEqual({
      name: 'rename title to headline, drop note, body',
      rollingUnsafe: true,
    });
    const { up } = gen({
      before,
      after,
      ...dropped,
      name: dropped?.name ?? '',
      allowDestructive: true,
    });
    expect(up).toContain('rename column "title" to "headline"');
    expect(up).toContain('drop column "body"');
    expect(up).toContain('drop column "note"');
    // And in the line that only asks for the flag.
    const flagless = refused({
      before,
      after: [posts('headline')],
      name: 'rename title to headline, drop body, note',
    });
    expect(printedRuns(flagless.fix)[0]?.name).toBe('rename title to headline, drop body, note');
  });

  test('a column called like one of the two verbs is answered for all the same', () => {
    const before = [posts('body', 'drop', 'rename')];
    const after = [posts('content', 'archived')];
    const both = refused({ before, after, name: 'rename body to content', rollingUnsafe: true });
    expect(both.cause).toContain('"drop" left "posts"');
    const name = 'rename body to content, drop to archived, drop rename';
    const { up } = gen({ before, after, name, rollingUnsafe: true, allowDestructive: true });
    expect(up.split('\n')).toEqual([
      'alter table "posts" rename column "body" to "content";',
      'alter table "posts" rename column "drop" to "archived";',
      'alter table "posts" drop column "rename";',
    ]);
    // What is printed is read back as it was meant.
    const flagless = refused({ before, after, name, allowDestructive: true });
    expect(printedRuns(flagless.fix)[0]?.name).toBe(name);
    const dropped = 'drop body, drop, rename';
    expect(
      gen({ before, after, name: dropped, rollingUnsafe: true, allowDestructive: true }).up,
    ).not.toContain('rename column');
  });

  test('a rename offered in place of one table`s drop keeps what was said of the other', () => {
    const notes = (name: string) => tableOf('notes', [textColumn(name)]);
    const before = [posts('title'), notes('title')];
    const after = [posts('headline'), notes('subject')];
    for (const asked of ['drop posts.title, drop notes.title', 'drop title']) {
      const [run] = printedRuns(refused({ before, after, name: asked, rollingUnsafe: true }).fix);
      expect(run?.name).toBe('rename posts.title to headline, drop notes.title');
      const { up } = gen({ before, after, ...run, name: run?.name ?? '', allowDestructive: true });
      expect(up).toContain('alter table "posts" rename column "title" to "headline"');
      expect(up).toContain('alter table "notes" drop column "title"');
    }
  });

  test('two tables that lose a column of one name to two fates are told apart', () => {
    const notes = (name: string) => tableOf('notes', [textColumn(name)]);
    const before = [posts('title'), notes('title')];
    const after = [posts('headline'), notes('subject')];
    const run = printedRuns(refused({ before, after, name: 'x' }).fix)[0];
    expect(run?.name).toBe('rename posts.title to headline, notes.title to subject');
    const { up } = gen({ before, after, ...run, name: run?.name ?? '' });
    expect(up).toBe(
      'alter table "posts" rename column "title" to "headline";\nalter table "notes" rename column "title" to "subject";',
    );
    // The name alone is every table's: where one of them has no such column, the line says whose.
    const plain = refused({ before, after, name: RENAME, rollingUnsafe: true });
    expect(printedRuns(plain.fix)[0]?.name).toBe(
      'rename posts.title to headline, notes.title to <column>',
    );
    const both = gen({
      before,
      after: [posts('headline'), tableOf('notes')],
      name: 'rename posts.title to headline, drop notes.title',
      rollingUnsafe: true,
      allowDestructive: true,
    });
    expect(both.up).toContain('alter table "notes" drop column "title"');
  });

  test('a column that another table retires, or drops after it was, is not the one that is asked for', () => {
    const notes = (more: Partial<EntityDescriptionLike>, ...columns: readonly string[]) =>
      tableOf(
        'notes',
        columns.map((name) => textColumn(name)),
        more,
      );
    const before = [posts('title'), notes({}, 'title')];
    const stays = [posts('title'), notes({ retired: ['title'] })];
    const retired = gen({ before, after: stays, name: 'retire title' }).snapshot;
    for (const [current, last] of [
      [snapshotOf(before), notes({ retired: ['title'] })],
      [retired, notes({ retired: ['title'] })],
      [retired, notes({})],
    ] as const) {
      const again = (name: string, more: Partial<Asked> = {}) =>
        generateMigration({ entities: [posts('headline'), last], current, now: AT, name, ...more });
      const both = { rollingUnsafe: true, allowDestructive: true };
      for (const name of ['x', 'rename posts.title to headline', RENAME]) {
        let fix = '';
        try {
          again(name);
        } catch (error) {
          fix = error instanceof UltimateError ? error.fix : String(error);
        }
        const [run] = printedRuns(fix);
        expect(run?.name).toBe(RENAME);
        const { up } = again(run?.name ?? '', both);
        expect(up).toContain('alter table "posts" rename column "title" to "headline";');
        expect(up).not.toContain('"notes" rename');
      }
      // Named with its table, it is the one that is asked for.
      expect(() => again('rename notes.title to headline', both)).toThrow('"notes"."title"');
    }
  });

  test('two new names for one column are refused, not the second one forgotten', () => {
    const before = [posts('title', 'note')];
    const after = [posts('headline', 'summary')];
    const both = { rollingUnsafe: true, allowDestructive: true };
    for (const name of [
      'rename title to headline, title to summary',
      'rename posts.title to headline, title to summary',
    ]) {
      const error = refused({ before, after, name: `${name}, drop note`, ...both });
      expect(error.cause).toContain('"posts"."title" to "headline" and to "summary"');
      const runs = printedRuns(error.fix);
      expect(runs.map((each) => each.name)).toEqual([
        'rename title to headline, drop note',
        'rename title to summary, drop note',
      ]);
      // Neither asks again about the column that was answered for.
      for (const run of runs) gen({ before, after, ...run, allowDestructive: true });
    }
    // Nor is what the name says after the slip forgotten.
    const late = refused({
      before: [posts('title', 'body')],
      after: [posts('headline', 'summary', 'content')],
      name: 'rename title to headline, title to summary, body to content',
      ...both,
    });
    expect(printedRuns(late.fix)[0]?.name).toBe('rename body to content, title to headline');
    // The same answer twice is one answer.
    const twice = 'rename title to headline, posts.title to headline, drop note';
    expect(gen({ before, after, name: twice, ...both }).up).toContain(
      'rename column "title" to "headline"',
    );
  });

  test('a rename that meets no column stops the command, whatever else leaves', () => {
    const nullable = (...names: readonly string[]) =>
      tableOf(
        'posts',
        names.map((name) => textColumn(name)),
      );
    const retired = gen({
      before: [nullable('title')],
      after: [tableOf('posts', [], { retired: ['title'] })],
      name: 'retire title',
    }).snapshot;
    const over =
      (current: typeof retired, name: string, ...names: readonly string[]) =>
      () =>
        generateMigration({
          entities: [nullable(...names)],
          current,
          now: AT,
          name,
          rollingUnsafe: true,
          allowDestructive: true,
        });
    // The one that is retired goes in this step, and with it every value.
    const slip = 'rename titel to headline';
    expect(over(retired, slip, 'headline')).toThrow('"posts"."title" left, and would be dropped');
    expect(over(retired, `${slip}, drop title`, 'headline')).toThrow('to rename "titel"');
    // And where none leaves: the new column would be empty beside the one that was meant.
    const both = snapshotOf([nullable('title')]);
    expect(over(both, slip, 'title', 'headline')).toThrow('no table loses a column of that name');
    expect(over(both, 'add headline', 'title', 'headline')().up).toContain('add column "headline"');
    // A table's name is no column's: its rename is asked for by `table:`.
    expect(over(both, 'rename posts to articles', 'title')().up).toBe('');
  });

  test('one column renamed and dropped by the same name is refused, whichever was meant', () => {
    const before = [posts('title')];
    const after = [posts('headline')];
    const both = { rollingUnsafe: true, allowDestructive: true };
    for (const name of [`${RENAME}, drop title`, 'drop posts.title, rename title to headline']) {
      const error = refused({ before, after, name, ...both });
      expect(error.cause).toContain('"posts"."title" to "headline" and to drop it');
      const [kept, dropped] = printedRuns(error.fix);
      expect(kept).toEqual({ name: RENAME, rollingUnsafe: true });
      expect(gen({ before, after, ...kept, name: kept?.name ?? '' }).up).toContain('rename column');
      expect(dropped?.name).toBe('drop title');
    }
    // Of two tables, `drop title` is the other one's.
    const { up } = gen({
      before: [...before, tableOf('notes', [textColumn('title')])],
      after: [...after, tableOf('notes')],
      name: 'rename posts.title to headline, drop title',
      ...both,
    });
    expect(up).toContain('alter table "notes" drop column "title"');
  });

  test('nor is one that was retired before, unless the drop is another table`s', () => {
    const nullable = (table: string, column: string) => tableOf(table, [textColumn(column)]);
    const kept = nullable('notes', 'title');
    const retired = gen({
      before: [nullable('posts', 'title'), kept],
      after: [tableOf('posts', [], { retired: ['title'] }), kept],
      name: 'retire title',
    }).snapshot;
    const run = (name: string, notes: EntityDescriptionLike) => () =>
      generateMigration({
        entities: [nullable('posts', 'headline'), notes],
        current: retired,
        now: AT,
        name,
        rollingUnsafe: true,
        allowDestructive: true,
      });
    for (const name of [`${RENAME}, drop title`, `${RENAME}, drop posts.title`]) {
      expect(run(name, kept)).toThrow('to rename "posts"."title" to "headline" and to drop it');
    }
    const { up } = run('rename posts.title to headline, drop notes.title', tableOf('notes', []))();
    expect(up).toContain('alter table "posts" rename column "title" to "headline";');
    expect(up).toContain('alter table "notes" drop column "title";');
    // Alone the name is that of the column nobody retired: the other one goes as it was going.
    const { up: dropped } = run('drop title', tableOf('notes', []))();
    expect(dropped).not.toContain('rename');
  });

  // With both flags the clause that was not finished was a drop of the column it named.
  test('a name that says what becomes of a column is read whole, or stops at the clause that is not', () => {
    const before = [posts('title', 'body')];
    const after = [posts('headline')];
    const both = { rollingUnsafe: true, allowDestructive: true };
    for (const [clause, name, whole] of [
      [
        'rename body to',
        `${RENAME}, rename body to`,
        `${RENAME}, rename <old column> to <new column>`,
      ],
      ['body to', `${RENAME}, body to`, `${RENAME}, rename <old column> to <new column>`],
      ['body', `${RENAME}, body`, `${RENAME}, rename <old column> to <new column>`],
      ['drop', `${RENAME}, drop`, `${RENAME}, drop <column>`],
      ['drop the body', `drop the body, ${RENAME}`, `drop <column>, ${RENAME}`],
      [
        'tidy up',
        `tidy up, ${RENAME}, drop body`,
        `rename <old column> to <new column>, ${RENAME}, drop body`,
      ],
      [
        'rename body content',
        'drop title, rename body content, note',
        'drop title, rename <old column> to <new column>, rename <old column> to <new column>',
      ],
    ] as const) {
      const error = refused({ before, after, name, ...both });
      expect(error.code).toBe('X_MIGRATION_IRREVERSIBLE');
      expect(error.cause).toContain(`"${clause}"`);
      expect(printedRuns(error.fix)).toEqual([{ name: whole, rollingUnsafe: true }]);
    }
    expect(refused({ before, after, name: `${RENAME},`, ...both }).cause).toContain(
      'an empty clause',
    );
    // Whatever is left to lose, and with no flag at all.
    expect(refused({ before, after: before, name: `${RENAME}, body` }).cause).toContain('"body"');
  });

  test('a rename that is not finished drops nothing, and a name that is prose stays one', () => {
    const before = [posts('title', 'body')];
    const both = { rollingUnsafe: true, allowDestructive: true };
    for (const name of ['rename body to', 'rename body as content', 'rename the body'])
      expect(refused({ before, after: [posts('title')], name, ...both }).cause).toContain(
        `"${name}"`,
      );
    // It asks for no rename: what leaves was left out of the entity, and the flag is the consent.
    const prose = gen({
      before,
      after: [posts('title')],
      name: 'drop the plaintext body',
      ...both,
    });
    expect(prose.up).toContain('drop column "body"');
    // Nothing leaves: nothing is lost by a clause that nobody reads.
    const more = [posts('title', 'body', 'note')];
    const calm = gen({
      before: [tableOf('posts')],
      after: [tableOf('posts', [textColumn('a')])],
      name: 'rename the button',
    });
    expect(calm.up).toContain('add column "a"');
    expect(gen({ before: more, after: more, name: 'rename partial indexes' }).up).toBe('');
  });

  test('the rename of a table is told as one, whatever column leaves beside it', () => {
    const notes = (...names: readonly string[]) =>
      tableOf(
        'notes',
        names.map((name) => textColumn(name)),
      );
    const articles = { ...posts('title'), name: 'articles', table: 'articles' };
    const error = refused({
      before: [posts('title'), notes('legacy')],
      after: [articles, notes()],
      name: 'rename posts to articles',
      rollingUnsafe: true,
      allowDestructive: true,
    });
    expect(error.cause).toContain('dropping table "posts"');
    expect(error.fix).toStartWith("table: 'posts'");
  });

  test('a slip in the old name is told, never taken for consent to drop the column it meant', () => {
    const run = { rollingUnsafe: true } as const;
    const both = { ...run, allowDestructive: true };
    const after = [tableOf('posts', [uuidColumn('headline', { notNull: false })])];
    const slip = { before: [posts('title')], after, name: 'rename titel to headline' };
    for (const flags of [{}, run, both]) {
      const error = refused({ ...slip, ...flags });
      expect(error.cause).toContain('"titel"');
      expect(error.cause).toContain('"posts"."title" left');
      expect(printedRuns(error.fix).map((each) => each.name)).toEqual([
        'rename title to <column>',
        'drop title',
      ]);
    }
    expect(gen({ ...slip, ...both, name: 'drop title' }).up).toContain('drop column "title"');
  });
});
