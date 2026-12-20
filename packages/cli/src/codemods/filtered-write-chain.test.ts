// The major-32 migration: a `db.<table>.updateWhere({…}, patch)` / `deleteWhere({…})` on one line
// becomes the filtered chain; every other call is listed with why it was not and the chain form to
// write. A second run changes nothing, a file that does not parse is never edited, and a string or
// a comment naming a call is no call.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './filtered-write-chain';
import {
  FROZEN_FRIENDS_REPO,
  FROZEN_POSTGRES_TEST,
  FROZEN_POSTS_REPO,
  FROZEN_POSTS_REPO_TEST,
} from './filtered-write-chain-frozen-fixture';

const REPO = 'apps/web/app/posts/repo.ts';
const UPDATE = '.where(filter).updateAll(patch, options)';
const DELETE = '.where(filter).deleteAll(options)';
const BIOME = JSON.stringify({ formatter: { lineWidth: 100 } });
const notice = (call: string, line: number, why: string): string => {
  const verb = call.endsWith('updateWhere') ? 'updateWhere' : 'deleteWhere';
  const chain = verb === 'updateWhere' ? UPDATE : DELETE;
  return `${call}(…) at line ${line}, not rewritten (${why}): a database() table handle has no ${verb} from 32.0.0 — write ${call.slice(0, -verb.length - 1)}${chain}, options only where the call passed them, and guard a filter value that can be undefined (X_WRITE_UNFILTERED); a Repo of your own keeps its ${verb}. A call this list misses is TS2339 in x verify's typecheck`;
};

/** The import every framework write hangs off: the app's db package. */
const IMPORT = "import { db } from '@shop/db';";

const run = async (files: Record<string, string>) => {
  const app = memoryCodemodApp({ 'biome.json': BIOME, ...files });
  return { app, result: await codemod.run(app) };
};

describe('unit · codemod filtered-write-chain', () => {
  test('the frozen 31.x calls: one-line literal filters rewritten, the rest reported', async () => {
    const files = {
      'dummy/apps/web/app/friends/repo.ts': FROZEN_FRIENDS_REPO,
      'apps/web/app/posts/repo.ts': `${IMPORT}\n${FROZEN_POSTS_REPO}`,
      'apps/web/app/posts/repo.test.ts': FROZEN_POSTS_REPO_TEST,
      'packages/db/src/postgres.test.ts': FROZEN_POSTGRES_TEST,
      'apps/web/app/friends/repo.ts': FROZEN_FRIENDS_REPO,
    };
    const { app, result } = await run(files);
    expect(result.changed).toEqual(['apps/web/app/friends/repo.ts', 'apps/web/app/posts/repo.ts']);
    expect(app.files['apps/web/app/friends/repo.ts']).toBe(
      FROZEN_FRIENDS_REPO.replace(
        'db.blocks.deleteWhere({ blockerId, blockedId })',
        'db.blocks.where({ blockerId, blockedId }).deleteAll()',
      ),
    );
    expect(app.files['apps/web/app/posts/repo.ts']).toBe(
      `${IMPORT}\n${FROZEN_POSTS_REPO}`.replace(
        'db.likes.deleteWhere({ orgId, postId, memberId })',
        'db.likes.where({ orgId, postId, memberId }).deleteAll()',
      ),
    );
    expect(app.files['apps/web/app/posts/repo.test.ts']).toBe(FROZEN_POSTS_REPO_TEST);
    expect(app.files['packages/db/src/postgres.test.ts']).toBe(FROZEN_POSTGRES_TEST);
    // `dummy/` is no app source directory: never read.
    expect(app.files['dummy/apps/web/app/friends/repo.ts']).toBe(FROZEN_FRIENDS_REPO);
    expect(result.skipped).toEqual([
      {
        path: 'apps/web/app/posts/repo.test.ts',
        reason: notice('db.comments.updateWhere', 1, 'it spans more than one line'),
      },
      {
        path: 'packages/db/src/postgres.test.ts',
        reason: notice(
          'db.participants.updateWhere',
          2,
          'the filter is no object literal naming its columns',
        ),
      },
    ]);

    const again = await codemod.run(app);
    expect(again.changed).toEqual([]);
    expect(again.skipped).toEqual(result.skipped);
  });

  test('an update keeps its patch and options, and a delete its options', async () => {
    const source = [
      IMPORT,
      'await db.posts.updateWhere({ id }, { title }, { actor });',
      'await db.transaction((tx) => tx.likes.deleteWhere({ postId: id }, { actor }));',
      'await db.tags.updateWhere({ orgId, name: "x" }, (patch), options,);',
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(result).toEqual({ changed: [REPO], skipped: [] });
    expect(app.files[REPO]).toBe(
      [
        IMPORT,
        'await db.posts.where({ id }).updateAll({ title }, { actor });',
        'await db.transaction((tx) => tx.likes.where({ postId: id }).deleteAll({ actor }));',
        'await db.tags.where({ orgId, name: "x" }).updateAll((patch), options);',
        '',
      ].join('\n'),
    );
  });

  test('each shape it cannot rewrite safely is reported with why, and left as written', async () => {
    const long = `await db.posts.updateWhere({ id }, { title: '${'x'.repeat(70)}' });`;
    const source = [
      IMPORT,
      'export const wipe = () => ctx?.db.runs?.deleteWhere({ id });',
      'await db.posts.updateWhere({ id }, { n: await db.likes.deleteWhere({ postId }) });',
      'await db.posts.deleteWhere({ ...filter });',
      'await db.posts.deleteWhere({});',
      'await db.posts.updateWhere({ id });',
      'await db.posts.deleteWhere({ id } /* the row */);',
      'await store.posts.deleteWhere({ id });',
      long,
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(app.files[REPO]).toBe(source);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('ctx?.db.runs?.deleteWhere', 2, 'the receiver is no db.<table> or tx.<table>'),
      notice('db.posts.updateWhere', 3, 'another filtered write sits inside it'),
      notice('db.likes.deleteWhere', 3, 'it sits inside another filtered write'),
      notice('db.posts.deleteWhere', 4, 'the filter is no object literal naming its columns'),
      notice('db.posts.deleteWhere', 5, 'the filter is no object literal naming its columns'),
      notice('db.posts.updateWhere', 6, 'it is not called as (filter, patch[, options])'),
      notice('db.posts.deleteWhere', 7, 'a comment sits inside it'),
      notice('store.posts.deleteWhere', 8, 'the receiver is no db.<table> or tx.<table>'),
      notice('db.posts.updateWhere', 9, 'its chain form would pass the formatter’s 100 columns'),
    ]);
  });

  test('a db/tx not resolved to the framework handle is reported, never rewritten', async () => {
    const UNVERIFIED =
      'its db/tx is not one this file imports from its db package or takes from a .transaction() callback';
    const source = [
      'export const drop = (db: SearchDb, id: string) => db.posts.deleteWhere({ id });',
      'export const loose = () => tx.posts.deleteWhere({ id });',
      'export const deep = () => ctx.db.posts.deleteWhere({ id });',
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(app.files[REPO]).toBe(source);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('db.posts.deleteWhere', 1, UNVERIFIED),
      notice('tx.posts.deleteWhere', 2, UNVERIFIED),
      notice('ctx.db.posts.deleteWhere', 3, 'the receiver is no db.<table> or tx.<table>'),
    ]);
  });

  test('a parenthesised callee or filter, type arguments and an optional call are reported', async () => {
    const PARTS = 'a parenthesis or type argument sits between its parts';
    const source = [
      IMPORT,
      'await (db.posts.deleteWhere)({ id });',
      'await db.posts.deleteWhere(({ id }));',
      'await db.posts.deleteWhere<Post>({ id });',
      'await db.posts.deleteWhere?.({ id });',
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(app.files[REPO]).toBe(source);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('db.posts.deleteWhere', 2, PARTS),
      notice('db.posts.deleteWhere', 3, PARTS),
      notice('db.posts.deleteWhere', 4, PARTS),
      notice('db.posts.deleteWhere', 5, 'it is an optional call'),
    ]);
  });

  test('a biome.jsonc with comments and trailing commas still sets the width', async () => {
    const call = `await db.posts.deleteWhere({ id, title: '${'x'.repeat(60)}' });`;
    const jsonc = '{\n  // the app is wide\n  "formatter": { "lineWidth": 120, },\n}\n';
    const app = memoryCodemodApp({ 'biome.jsonc': jsonc, [REPO]: `${IMPORT}\n${call}\n` });
    expect(await codemod.run(app)).toEqual({ changed: [REPO], skipped: [] });
  });

  test("the formatter's width is the app's own: Biome's 80 when biome.json names none", async () => {
    const call = `await db.posts.deleteWhere({ id, title: '${'x'.repeat(30)}' });`;
    const app = memoryCodemodApp({ [REPO]: `${IMPORT}\n${call}\n` });
    expect(call.length + 6).toBeGreaterThan(80);
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('db.posts.deleteWhere', 2, 'its chain form would pass the formatter’s 80 columns'),
    ]);
  });

  test('a wider biome.json width, or its javascript override, admits a longer chain', async () => {
    const call = `await db.posts.deleteWhere({ id, title: '${'x'.repeat(60)}' });`;
    const chain = call.replace('deleteWhere(', 'where(').replace('});', '}).deleteAll();');
    expect(chain.length).toBeGreaterThan(100);
    for (const config of [
      { formatter: { lineWidth: 120 } },
      { formatter: { lineWidth: 80 }, javascript: { formatter: { lineWidth: 120 } } },
    ]) {
      const app = memoryCodemodApp({
        'biome.json': JSON.stringify(config),
        [REPO]: `${IMPORT}\n${call}\n`,
      });
      expect(await codemod.run(app)).toEqual({ changed: [REPO], skipped: [] });
      expect(app.files[REPO]).toBe(`${IMPORT}\n${chain}\n`);
    }
  });

  test('a .ts generic arrow parses as TypeScript, never as a JSX element', async () => {
    const source = `${IMPORT}\nconst first = <T>(rows: readonly T[]) => rows[0];\nawait db.posts.deleteWhere({ id });\n`;
    const { app, result } = await run({ [REPO]: source });
    expect(result).toEqual({ changed: [REPO], skipped: [] });
    expect(app.files[REPO]).toBe(
      source.replace('deleteWhere({ id })', 'where({ id }).deleteAll()'),
    );
  });

  test('a file that does not parse is reported and never edited', async () => {
    const source = 'await db.posts.deleteWhere({ id });\nexport const = ;\n';
    const { app, result } = await run({ [REPO]: source });
    expect(app.files[REPO]).toBe(source);
    expect(result).toEqual({
      changed: [],
      skipped: [
        { path: REPO, reason: notice('db.posts.deleteWhere', 1, 'the file does not parse') },
      ],
    });
  });

  test('whitespace and comments between the parts of a call still match', async () => {
    const source = 'db /* a */ .posts\n  // b\n  .deleteWhere /* c */ ({ id });\n';
    const { result } = await run({ [REPO]: source });
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('db.posts.deleteWhere', 1, 'it spans more than one line'),
    ]);
  });

  test('a string, a template or a comment naming a call is not one', async () => {
    const source = [
      "const a = 'db.posts.deleteWhere({ id })';",
      `const b = \`db.posts.updateWhere(\${x}, y)\`;`,
      '// db.posts.deleteWhere({ id })',
      'const n = await repo.updateWhere(filter, patch);',
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(result).toEqual({ changed: [], skipped: [] });
    expect(app.files[REPO]).toBe(source);
  });

  test('only app sources are read, and node_modules never', async () => {
    const call = `${IMPORT}\ndb.posts.deleteWhere({ id });\n`;
    const { app, result } = await run({
      'scripts/seed.ts': call,
      'packages/db/node_modules/x/index.ts': call,
      'packages/db/src/seed.tsx': call,
    });
    expect(result.changed).toEqual(['packages/db/src/seed.tsx']);
    expect(app.files['scripts/seed.ts']).toBe(call);
    expect(app.files['packages/db/node_modules/x/index.ts']).toBe(call);
  });
});
