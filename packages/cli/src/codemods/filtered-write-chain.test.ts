// The major-32 migration, report-only: every `<x>.<table>.updateWhere(…)` / `deleteWhere(…)` call
// the masked scan sees is listed with the chain form to write, and no file is edited — a call it
// cannot see is TS2339 in the app's typecheck. A string or a comment naming one is no call.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './filtered-write-chain';

const REPO = 'apps/web/app/posts/repo.ts';
const UPDATE = '.where(filter).updateAll(patch, options)';
const DELETE = '.where(filter).deleteAll(options)';
const notice = (call: string, line: number, verb: string, chain: string): string =>
  `${call}(…) at line ${line}: a database() table handle has no ${verb} from 32.0.0 — write ${call.slice(0, -verb.length - 1)}${chain}, options only where the call passed them, and guard a filter value that can be undefined (X_WRITE_UNFILTERED); a Repo of your own keeps its ${verb}. A call this list misses is TS2339 in x verify's typecheck`;

describe('unit · codemod filtered-write-chain', () => {
  test('every call is reported with its chain form, and no file changes', async () => {
    const source = [
      "import { db } from '@app/db';",
      'export const unlike = () => db.likes.deleteWhere({ orgId, postId });',
      'export const mark = () => tx.participants.updateWhere(key, { lastReadAt }, { orgId });',
      'export const wipe = () => ctx?.db.runs?.deleteWhere(...args);',
      'await db.posts.updateWhere({ id }, { n: await db.likes.deleteWhere({ postId }) });',
      '',
    ].join('\n');
    const app = memoryCodemodApp({ [REPO]: source });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(source);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      { path: REPO, reason: notice('db.likes.deleteWhere', 2, 'deleteWhere', DELETE) },
      { path: REPO, reason: notice('tx.participants.updateWhere', 3, 'updateWhere', UPDATE) },
      { path: REPO, reason: notice('ctx?.db.runs?.deleteWhere', 4, 'deleteWhere', DELETE) },
      { path: REPO, reason: notice('db.posts.updateWhere', 5, 'updateWhere', UPDATE) },
      { path: REPO, reason: notice('db.likes.deleteWhere', 5, 'deleteWhere', DELETE) },
    ]);
  });

  test('whitespace and comments between the parts of a call still match', async () => {
    const source = 'db /* a */ .posts\n  // b\n  .deleteWhere /* c */ ({ id });\n';
    const result = await codemod.run(memoryCodemodApp({ [REPO]: source }));
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('db.posts.deleteWhere', 1, 'deleteWhere', DELETE),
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
    const app = memoryCodemodApp({ [REPO]: source });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('only app sources are read, and node_modules never', async () => {
    const call = 'db.posts.deleteWhere({ id });\n';
    const app = memoryCodemodApp({
      'scripts/seed.ts': call,
      'packages/db/node_modules/x/index.ts': call,
      'packages/db/src/seed.tsx': call,
    });
    const result = await codemod.run(app);
    expect(result.skipped.map((skip) => skip.path)).toEqual(['packages/db/src/seed.tsx']);
  });
});
