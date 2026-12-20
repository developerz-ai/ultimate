// The all-bounded codemod: a `db.`/`tx.` chain ending in a bare `.all()` that is a list read for a
// page — ordered, and the answer of a named function — gains `.limit(50)`, the page 31.x answered;
// every other unbounded read is reported. A second run changes nothing; an unparsable file is not
// edited; tests, a bounded chain and a `// why:` are left alone.

import { describe, expect, test } from 'bun:test';
import { codemod } from './all-bounded';
import {
  FROZEN_BOUNDED_READS,
  FROZEN_UNBOUNDED_LIST,
  FROZEN_WALKED_READS,
} from './all-bounded-frozen-fixture';
import { memoryCodemodApp } from './codemod';

const REPO = 'apps/web/app/posts/repo.ts';
const BIOME = JSON.stringify({ formatter: { lineWidth: 100 } });
const notice = (read: string, line: number, why: string): string =>
  `${read}….all() at line ${line}, not bounded (${why}): from 32.0.0 a bare .all() refuses X_ENTITY_ALL_TRUNCATED once more than its first 50 rows match — write .inBatches(1000) to visit every row, or .limit(n) before .all() for the one page meant; a // why: naming the bound on the chain's first line exempts it from the repo-unbounded guard`;
const UNORDERED = 'it names no .orderBy(), so it reads as every row rather than one page';
const UNRETURNED = 'its rows are not what a named function answers';

const run = async (files: Record<string, string>) => {
  const app = memoryCodemodApp({ 'biome.json': BIOME, ...files });
  return { app, result: await codemod.run(app) };
};

describe('unit · codemod all-bounded', () => {
  test('is a codemod the engine can order', () => {
    expect(codemod.id).toBe('all-bounded');
    expect(codemod.since).toBe('32.0.0');
  });

  test('the frozen 31.x reads: the returned ordered list gains .limit(50), the rest are reported', async () => {
    const { app, result } = await run({
      [REPO]: FROZEN_UNBOUNDED_LIST,
      'apps/web/app/posts/slugs.ts': FROZEN_WALKED_READS,
      'apps/web/app/friends/repo.ts': FROZEN_BOUNDED_READS,
    });
    expect(result.changed).toEqual([REPO]);
    expect(app.files[REPO]).toBe(
      FROZEN_UNBOUNDED_LIST.replace("    .orderBy('id')\n", "    .orderBy('id')\n    .limit(50)\n"),
    );
    expect(app.files['apps/web/app/posts/slugs.ts']).toBe(FROZEN_WALKED_READS);
    expect(app.files['apps/web/app/friends/repo.ts']).toBe(FROZEN_BOUNDED_READS);
    const slugs = 'apps/web/app/posts/slugs.ts';
    expect(result.skipped).toEqual([
      { path: slugs, reason: notice('db.posts', 2, UNRETURNED) },
      { path: slugs, reason: notice('db.posts', 7, UNORDERED) },
      { path: slugs, reason: notice('db.posts', 10, UNRETURNED) },
    ]);

    const again = await codemod.run(app);
    expect(again.changed).toEqual([]);
    expect(again.skipped).toEqual(result.skipped);
  });

  test('a read reported below an inserted bound names its line in the file as written back', async () => {
    const { app, result } = await run({
      [REPO]: `${FROZEN_UNBOUNDED_LIST}\n${FROZEN_WALKED_READS}`,
    });
    expect(result.changed).toEqual([REPO]);
    const lines = (app.files[REPO] ?? '').split('\n');
    const reported = result.skipped.map((skip) => Number(/at line (\d+)/.exec(skip.reason)?.[1]));
    expect(reported).toEqual([10, 15, 18]);
    expect(reported.map((line) => lines[line - 1]?.includes('db.posts'))).toEqual([
      true,
      true,
      true,
    ]);
    expect((await codemod.run(app)).skipped).toEqual(result.skipped);
  });

  test('a one-line page read, a tx and a ctx.db read are bounded in place', async () => {
    const source = [
      "export const list = () => db.posts.orderBy('id').all();",
      'export async function thread(postId: PostId) {',
      "  return await tx.comments.where({ postId }).orderBy('createdAt')?.all();",
      '}',
      'export function tags() {',
      "  return ctx.db.tags.orderBy('name').all();",
      '}',
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(result).toEqual({ changed: [REPO], skipped: [] });
    expect(app.files[REPO]).toBe(
      [
        "export const list = () => db.posts.orderBy('id').limit(50).all();",
        'export async function thread(postId: PostId) {',
        "  return await tx.comments.where({ postId }).orderBy('createdAt').limit(50)?.all();",
        '}',
        'export function tags() {',
        "  return ctx.db.tags.orderBy('name').limit(50).all();",
        '}',
        '',
      ].join('\n'),
    );
  });

  test('each page read it cannot bound safely is reported with why, and left as written', async () => {
    const source = [
      `export const wide = () => db.posts.where({ title: '${'x'.repeat(20)}' }).orderBy('id').all();`,
      "export const ranked = () => db.posts.orderBy('id').preload('author', { where: (r) => r }).all();",
      "export const noted = () => db.posts.orderBy('id') /* newest */.all();",
      '',
    ].join('\n');
    const { app, result } = await run({ [REPO]: source });
    expect(app.files[REPO]).toBe(source);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice('db.posts', 1, 'bounded, it would pass the formatter’s 100 columns'),
      notice(
        'db.posts',
        2,
        'a function argument in it is laid out by the formatter, not this edit',
      ),
      notice('db.posts', 3, 'a comment sits inside it'),
    ]);
  });

  test('a bound, a non-handle chain, Promise.all and a test file are never touched', async () => {
    const source = [
      "export const a = () => db.posts.orderBy('id').page();",
      "export const b = () => db.posts.orderBy('id').keyset(after).all();",
      "export const c = () => rows.orderBy('id').all();",
      'export const d = () => Promise.all([one, two]);',
      'export const e = () => db.posts.where({ id }).one();',
      '',
    ].join('\n');
    const unbounded = "export const f = () => db.posts.orderBy('id').all();\n";
    const { app, result } = await run({
      [REPO]: source,
      'apps/web/app/posts/repo.test.ts': unbounded,
    });
    expect(result).toEqual({ changed: [], skipped: [] });
    expect(app.files[REPO]).toBe(source);
    expect(app.files['apps/web/app/posts/repo.test.ts']).toBe(unbounded);
  });

  test('a file that does not parse is reported and never edited', async () => {
    const source = "export const list = () => db.posts.orderBy('id').all();\nexport const = ;\n";
    const { app, result } = await run({ [REPO]: source });
    expect(app.files[REPO]).toBe(source);
    expect(result).toEqual({
      changed: [],
      skipped: [
        {
          path: REPO,
          reason:
            'the file does not parse, so no .all() in it was bounded: give each db.<table>/tx.<table> chain ending in .all() a .limit(n), or .inBatches(1000) to visit every row (X_ENTITY_ALL_TRUNCATED)',
        },
      ],
    });
  });
});
