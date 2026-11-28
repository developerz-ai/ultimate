// The major-32 migration: a table handle's `updateWhere(filter, patch)` / `deleteWhere(filter)` become
// the chain's `.where(filter).updateAll(patch)` / `.where(filter).deleteAll()`, options kept; a
// repository's own `updateWhere` (the `Repo` contract) and a call it cannot parse are left alone.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './filtered-write-chain';

const REPO = 'apps/web/app/posts/repo.ts';

describe('unit · codemod filtered-write-chain', () => {
  test('both calls on db and tx handles, options and multi-line arguments kept', async () => {
    const app = memoryCodemodApp({
      [REPO]: [
        'export const unlike = () => db.likes.deleteWhere({ orgId, postId });',
        'export const mark = () => tx.participants.updateWhere(key, { lastReadAt }, { orgId });',
        'export const wipe = () => ctx.db.runs.deleteWhere({ id }, { orgId });',
        'export const move = () =>',
        '  db.posts.updateWhere(',
        "    { orgId, status: 'draft' },",
        '    { title: `a, b` },',
        '  );',
        '',
      ].join('\n'),
    });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(
      [
        'export const unlike = () => db.likes.where({ orgId, postId }).deleteAll();',
        'export const mark = () => tx.participants.where(key).updateAll({ lastReadAt }, { orgId });',
        'export const wipe = () => ctx.db.runs.where({ id }).deleteAll({ orgId });',
        'export const move = () =>',
        "  db.posts.where({ orgId, status: 'draft' }).updateAll({ title: `a, b` });",
        '',
      ].join('\n'),
    );
    expect(result).toEqual({ changed: [REPO], skipped: [] });
  });

  test("a repository's own updateWhere is the Repo contract, never rewritten", async () => {
    const source = 'const n = await repo.updateWhere(filter, patch, options);\n';
    const app = memoryCodemodApp({ 'packages/db/src/store.ts': source });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files['packages/db/src/store.ts']).toBe(source);
  });

  test('a call with the wrong argument count is reported with the edit, not guessed at', async () => {
    const source = 'db.posts.updateWhere({ id });\n';
    const app = memoryCodemodApp({ [REPO]: source });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(source);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      {
        path: REPO,
        reason:
          'db.posts.updateWhere(…) at line 1 takes arguments this codemod does not rewrite: write it as .where(filter).updateAll(patch)',
      },
    ]);
  });

  test('a second run changes nothing', async () => {
    const app = memoryCodemodApp({ [REPO]: 'db.likes.deleteWhere({ id });\n' });
    await codemod.run(app);
    const once = { ...app.files };
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(once);
  });
});
