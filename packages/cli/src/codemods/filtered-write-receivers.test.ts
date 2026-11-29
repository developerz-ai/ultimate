// Which roots are a `database(…)` handle: an import is resolved to the exact module it names (a
// package's entry, re-exports followed), and a parameter or local of the same name shadows it —
// both reported, never rewritten.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './filtered-write-chain';
import { DB_PACKAGE } from './filtered-write-chain-fixture';

const REPO = 'apps/web/app/posts/repo.ts';
const unresolved = (line: number, verb = 'deleteWhere', chain = '.where(filter).deleteAll()') =>
  `db.posts.${verb}(…) at line ${line} is on db, which this codemod cannot resolve to a database() handle from '@ultimat3/entity': if it is one, write it as ${chain}; a Repo of your own keeps its ${verb}`;
const shadowed = (line: number) =>
  `db.posts.deleteWhere(…) at line ${line} is on db, which a parameter or local of that name shadows here: if it is the database() handle, write it as .where(filter).deleteAll(); a Repo of your own keeps its deleteWhere`;

describe('unit · filtered-write-chain receivers', () => {
  test('a parameter or local named like the handle shadows it; outside that scope it is the handle', async () => {
    const source = [
      "import { db } from '@app/db';",
      'export const a = (db: Repo) => db.posts.deleteWhere({ id });',
      'export function b() {',
      '  const db = makeRepo();',
      '  return db.posts.deleteWhere({ id });',
      '}',
      'export async function c({ db }: Ctx) {',
      '  await db.posts.deleteWhere({ id });',
      '}',
      'db.posts.deleteWhere({ id });',
      '',
    ].join('\n');
    const app = memoryCodemodApp({ ...DB_PACKAGE, [REPO]: source });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(
      source.replace('\ndb.posts.deleteWhere({ id });', '\ndb.posts.where({ id }).deleteAll();'),
    );
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      shadowed(2),
      shadowed(5),
      shadowed(8),
    ]);
  });

  test('an import is resolved to the module it names, not to any file of that workspace', async () => {
    const legacy = "import { db } from './legacy';\ndb.posts.deleteWhere({ id });\n";
    const app = memoryCodemodApp({
      ...DB_PACKAGE,
      'packages/db/src/legacy.ts': 'export const db = { posts: new PostsRepo() };\n',
      'packages/db/src/seed.ts': legacy,
    });
    const result = await codemod.run(app);
    expect(app.files['packages/db/src/seed.ts']).toBe(legacy);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([unresolved(2)]);
  });

  test('a package entry that does not export the handle does not resolve it', async () => {
    const source = "import { db } from '@app/db';\ndb.posts.deleteWhere({ id });\n";
    const app = memoryCodemodApp({
      ...DB_PACKAGE,
      'packages/db/src/index.ts': "export { other } from './client';\n",
      [REPO]: source,
    });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(source);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([unresolved(2)]);
  });

  test('a subpath export and a renamed re-export resolve to the declaring file', async () => {
    const source = "import { store } from '@app/db/handle';\nstore.posts.deleteWhere({ id });\n";
    const app = memoryCodemodApp({
      ...DB_PACKAGE,
      'packages/db/package.json': JSON.stringify({
        name: '@app/db',
        exports: { '.': './src/index.ts', './handle': { default: './src/handle.ts' } },
      }),
      'packages/db/src/handle.ts': "export { db as store } from './client';\n",
      [REPO]: source,
    });
    const result = await codemod.run(app);
    expect(app.files[REPO]).toBe(
      "import { store } from '@app/db/handle';\nstore.posts.where({ id }).deleteAll();\n",
    );
    expect(result.skipped).toEqual([]);
  });
});
