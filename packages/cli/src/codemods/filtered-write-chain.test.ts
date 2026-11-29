// The major-32 migration: a table handle's `updateWhere(filter, patch)` / `deleteWhere(filter)` become
// the chain's `.where(filter).updateAll(patch)` / `.where(filter).deleteAll()`, options kept — only on
// a root that resolves to a `database(…)` handle. A repository's own `updateWhere` (the `Repo`
// contract), a root it cannot resolve and a call it cannot parse are left alone, the last two reported.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod, emitCalls, planCalls } from './filtered-write-chain';
import { DB_PACKAGE } from './filtered-write-chain-fixture';

const REPO = 'apps/web/app/posts/repo.ts';
const IMPORT_DB = "import { db } from '@app/db';\n";

/** The app with the db package and `REPO` holding `body` after the db import. */
const appWith = (body: string, head = IMPORT_DB) =>
  memoryCodemodApp({ ...DB_PACKAGE, [REPO]: `${head}${body}` });

describe('unit · codemod filtered-write-chain', () => {
  test('both calls on an imported database() handle, options and multi-line arguments kept', async () => {
    const app = appWith(
      [
        'export const unlike = () => db.likes.deleteWhere({ orgId, postId });',
        'export const mark = () => db.participants.updateWhere(key, { lastReadAt }, { orgId });',
        'export const wipe = () => db.runs.deleteWhere({ id }, { orgId });',
        'export const move = () =>',
        '  db.posts.updateWhere(',
        "    { orgId, status: 'draft' },",
        '    { title: `a, b` },',
        '  );',
        '',
      ].join('\n'),
    );
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(
      IMPORT_DB +
        [
          'export const unlike = () => db.likes.where({ orgId, postId }).deleteAll();',
          'export const mark = () => db.participants.where(key).updateAll({ lastReadAt }, { orgId });',
          'export const wipe = () => db.runs.where({ id }).deleteAll({ orgId });',
          'export const move = () =>',
          "  db.posts.where({ orgId, status: 'draft' }).updateAll({ title: `a, b` });",
          '',
        ].join('\n'),
    );
    expect(result).toEqual({ changed: [REPO], skipped: [] });
  });

  test('a handle declared in the file, or imported relatively inside the db package', async () => {
    const local = [
      "import { database as open } from '@ultimat3/entity';",
      'const store = open(entities);',
      'store.posts.deleteWhere({ id });',
      '',
    ].join('\n');
    const seed = "import { db } from './client';\ndb.posts.deleteWhere({ id });\n";
    const app = memoryCodemodApp({
      ...DB_PACKAGE,
      'apps/web/app/local.ts': local,
      'packages/db/src/seed.ts': seed,
    });
    const result = await codemod.run(app);
    expect(app.files['apps/web/app/local.ts']).toBe(
      local.replace('store.posts.deleteWhere({ id })', 'store.posts.where({ id }).deleteAll()'),
    );
    expect(app.files['packages/db/src/seed.ts']).toBe(
      "import { db } from './client';\ndb.posts.where({ id }).deleteAll();\n",
    );
    expect(result.skipped).toEqual([]);
  });

  test("a repository's own updateWhere is the Repo contract, never rewritten", async () => {
    const source = 'const n = await repo.updateWhere(filter, patch, options);\n';
    const app = memoryCodemodApp({ 'packages/db/src/store.ts': source });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files['packages/db/src/store.ts']).toBe(source);
  });

  test('a custom Repo stored as db.posts is reported, never rewritten into a chain it lacks', async () => {
    const source = [
      'const db = { posts: new PostsRepo() };',
      'await db.posts.deleteWhere({ id });',
      'await tx.likes.updateWhere({ id }, { n: 1 });',
      '',
    ].join('\n');
    const app = memoryCodemodApp({ ...DB_PACKAGE, [REPO]: source });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(source);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      {
        path: REPO,
        reason:
          "db.posts.deleteWhere(…) at line 2 is on db, which this codemod cannot resolve to a database() handle from '@ultimat3/entity': if it is one, write it as .where(filter).deleteAll(); a Repo of your own keeps its deleteWhere",
      },
      {
        path: REPO,
        reason:
          "tx.likes.updateWhere(…) at line 3 is on tx, which this codemod cannot resolve to a database() handle from '@ultimat3/entity': if it is one, write it as .where(filter).updateAll(patch); a Repo of your own keeps its updateWhere",
      },
    ]);
  });

  test('a paren inside a comment or a string does not end the call', async () => {
    const app = appWith(
      [
        'db.posts.deleteWhere(/* ) */ { id });',
        `db.posts.updateWhere({ title: ')' }, { body: \`(\${x})\` } // )\n);`,
        '',
      ].join('\n'),
    );
    await codemod.run(app);
    expect(app.files[REPO]).toBe(
      IMPORT_DB +
        [
          'db.posts.where(/* ) */ { id }).deleteAll();',
          `db.posts.where({ title: ')' }).updateAll({ body: \`(\${x})\` } // )\n);`,
          '',
        ].join('\n'),
    );
  });

  test('a call nested in another is rewritten inside it, never as a detached second edit', async () => {
    const app = appWith(
      'await db.posts.updateWhere({ id }, { n: await db.likes.deleteWhere({ postId }) });\n',
    );
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(
      `${IMPORT_DB}await db.posts.where({ id }).updateAll({ n: await db.likes.where({ postId }).deleteAll() });\n`,
    );
    expect(result).toEqual({ changed: [REPO], skipped: [] });
  });

  test('a top-level spread argument is reported, never rewritten into a filter', async () => {
    const app = appWith('db.posts.deleteWhere(...args);\ndb.posts.updateWhere(filter, ...rest);\n');
    const before = app.files[REPO];
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(before);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      'db.posts.deleteWhere(…) at line 2 spreads its arguments, which this codemod does not split: write it as .where(filter).deleteAll()',
      'db.posts.updateWhere(…) at line 3 spreads its arguments, which this codemod does not split: write it as .where(filter).updateAll(patch)',
    ]);
  });

  test('the rewrite reads each call a bounded number of times, not once per argument', () => {
    const count = 2000;
    const body = Array.from(
      { length: count },
      (_, n) => `db.t.updateWhere({ id: ${n} }, { n: await db.u.deleteWhere({ id: ${n} }) });`,
    ).join('\n');
    const plan = planCalls(body, REPO, new Map([['db', new Set<number>()]]));
    expect(plan.calls).toHaveLength(2 * count);
    let reads = 0;
    const counted = new Proxy(plan.calls, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    const next = emitCalls(body, plan.masked, counted);
    expect(next).toContain(
      'db.t.where({ id: 1999 }).updateAll({ n: await db.u.where({ id: 1999 }).deleteAll() });',
    );
    // Linear: a few reads per call (and a binary search per argument). Quadratic was ~16 million.
    expect(reads).toBeLessThan(40 * plan.calls.length);
  });

  test('a call with the wrong argument count is reported with the edit, not guessed at', async () => {
    const app = appWith('db.posts.updateWhere({ id });\n');
    const before = app.files[REPO];
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(before);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      {
        path: REPO,
        reason:
          'db.posts.updateWhere(…) at line 2 takes arguments this codemod does not rewrite: write it as .where(filter).updateAll(patch)',
      },
    ]);
  });

  test('a second run changes nothing', async () => {
    const app = appWith('db.likes.deleteWhere({ id });\n');
    await codemod.run(app);
    const once = { ...app.files };
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(once);
  });
});
