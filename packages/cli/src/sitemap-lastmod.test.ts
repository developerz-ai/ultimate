// `lastmodOf`: where each sitemap `<lastmod>` comes from, and that a page nobody can date has none.
// Failure cases first. Each `'git'` case runs in a repository of its own, whose commits are dated.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
// why: Bun has no way to set a file's modification time.
import { utimes } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { logger } from '@ultimat3/core';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { LASTMOD_RECORD, lastmodOf, resetLastmodCache, revisionOf } from './sitemap-lastmod';

const PAGE = 'apps/web/site/page.tsx';
const SOURCE = 'export {};\n';
const FIRST = '2026-01-02T03:04:05.000Z';
const SECOND = '2026-03-04T05:06:07.000Z';

const trees: TempTree[] = [];
afterEach(async () => {
  resetLastmodCache();
  await Promise.all(trees.splice(0).map((tree) => tree.dispose()));
});
const owned = (): TempTree => {
  const tree = tempTree('lastmod-');
  trees.push(tree);
  return tree;
};

const run = async (tree: TempTree, cwd: string, date: string, ...args: readonly string[]) => {
  const child = tree.spawn(['git', ...args], {
    cwd,
    env: { ...tree.gitEnv, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
  });
  expect(await child.exited).toBe(0);
};

/** `PAGE` committed at `FIRST`, and another file at `SECOND`. */
const repository = async (tree: TempTree, root = tree.path): Promise<string> => {
  await Bun.write(join(root, PAGE), SOURCE);
  await run(tree, root, FIRST, 'init', '-q');
  await run(tree, root, FIRST, 'add', '-A');
  await run(tree, root, FIRST, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'page');
  await Bun.write(join(root, 'README.md'), 'x\n');
  await run(tree, root, SECOND, 'add', '-A');
  await run(tree, root, SECOND, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'readme');
  return root;
};

/** A tree as an image holds it: the source, no `.git`, and every file as old as the build. */
const image = async (record?: unknown): Promise<string> => {
  const { path } = owned();
  await Bun.write(join(path, PAGE), SOURCE);
  if (record !== undefined) await Bun.write(join(path, LASTMOD_RECORD), JSON.stringify(record));
  return path;
};

/** What `lastmodOf` logged, while `ask` ran. */
const warnedBy = (ask: () => void): readonly unknown[] => {
  const lines: unknown[] = [];
  const spy = spyOn(logger, 'warn').mockImplementation(
    (line, meta) => void lines.push([line, meta]),
  );
  try {
    ask();
  } finally {
    spy.mockRestore();
  }
  return lines;
};

describe("lastmodOf — 'git' with no date to give", () => {
  test('an image with no recorded date writes none: its mtime is when it was built', async () => {
    const root = await image();
    await Bun.write(join(root, 'apps/web/site/two/page.tsx'), SOURCE);
    const lines = warnedBy(() => {
      expect(lastmodOf(PAGE, 'git', root)).toBeUndefined();
      expect(lastmodOf('apps/web/site/two/page.tsx', 'git', root)).toBeUndefined();
    });
    // Once for the process, whatever the sitemap asks: the missing dates are one fact.
    expect(lines).toEqual([
      [
        'seo.sitemap.undated',
        { cause: expect.stringContaining('no git work tree'), fix: expect.any(String) },
      ],
    ]);
  });

  test('a shallow clone writes none: git dates every older file at its oldest commit', async () => {
    const tree = owned();
    const origin = await repository(tree, join(tree.path, 'origin'));
    const clone = join(tree.path, 'clone');
    await run(tree, tree.path, FIRST, 'clone', '-q', '--depth', '1', `file://${origin}`, clone);
    const lines = warnedBy(() => expect(lastmodOf(PAGE, 'git', clone)).toBeUndefined());
    expect(lines).toEqual([
      [
        'seo.sitemap.undated',
        { cause: expect.stringContaining('shallow'), fix: 'git fetch --unshallow' },
      ],
    ]);
  });

  test('a page never committed has no date, whatever its mtime says', async () => {
    const root = await repository(owned());
    await Bun.write(join(root, 'apps/web/site/new/page.tsx'), SOURCE);
    expect(lastmodOf('apps/web/site/new/page.tsx', 'git', root)).toBeUndefined();
  });

  test.each([
    ['not an object', 7],
    ['no such page', {}],
    ['a date that is none', { [PAGE]: { date: 'yesterday', revision: revisionOf(SOURCE) } }],
    ['another shape', { [PAGE]: FIRST }],
    ['a name off the prototype chain', JSON.parse('{"__proto__":{"x":1}}')],
    // The source changed after it was dated: an interrupted build left the file behind.
    ['another version of the page', { [PAGE]: { date: FIRST, revision: revisionOf('older') } }],
  ])('a record with %s dates nothing', async (_name, record) => {
    const root = await image(record);
    expect(lastmodOf(PAGE, 'git', root)).toBeUndefined();
    expect(lastmodOf('__proto__', 'git', root)).toBeUndefined();
  });

  // One line for the process, as a git that fails for one page fails for the next.
  test('a page git does not answer for has none, and that is said once, with what says why', async () => {
    const tree = owned();
    await Bun.write(join(tree.path, PAGE), SOURCE);
    await run(tree, tree.path, FIRST, 'init', '-q');
    const pages = [PAGE, 'apps/web/site/[slug]/page.tsx'];
    const lines = warnedBy(() => {
      for (const page of pages) expect(lastmodOf(page, 'git', tree.path)).toBeUndefined();
    });
    expect(lines).toEqual([
      [
        'seo.sitemap.undated',
        {
          cause: `git log failed for ${PAGE}, so it gets no <lastmod>, nor does any other page it fails for`,
          fix: `git --literal-pathspecs log -1 --format=%cI HEAD -- ${PAGE}   # says why`,
        },
      ],
    ]);
  });

  test('a record that is not JSON dates nothing', async () => {
    const root = await image();
    await Bun.write(join(root, LASTMOD_RECORD), '{');
    expect(lastmodOf(PAGE, 'git', root)).toBeUndefined();
  });

  test("'none' is always undefined", async () => {
    expect(lastmodOf(PAGE, 'none', await repository(owned()))).toBeUndefined();
  });
});

describe('lastmodOf', () => {
  test("'git' is the last commit that touched the file, in UTC", async () => {
    const root = await repository(owned());
    expect(lastmodOf(PAGE, 'git', root)).toBe(FIRST);
    expect(lastmodOf('README.md', 'git', root)).toBe(SECOND);
  });

  test("'git' in an image is the date the build recorded, and says nothing", async () => {
    const root = await image({ [PAGE]: { date: FIRST, revision: revisionOf(SOURCE) } });
    expect(warnedBy(() => expect(lastmodOf(PAGE, 'git', root)).toBe(FIRST))).toEqual([]);
  });

  test("'mtime' is still the file's own, and is read once per process", async () => {
    const root = await image();
    const modified = new Date(SECOND);
    await utimes(join(root, PAGE), modified, modified);
    expect(lastmodOf(PAGE, 'mtime', root)).toBe(SECOND);
    await Bun.file(join(root, PAGE)).delete();
    expect(lastmodOf(PAGE, 'mtime', root)).toBe(SECOND);
  });
});
