// `x build` with `seo.sitemap.lastmod: 'git'`, end to end but for the daemon: the dates in the image
// are git's, moved by no build and given to no page that changed under it.

import { describe, expect, spyOn, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { loadApp } from './app-load';
import { exec } from './exec';
import { IMAGE_RECORD } from './sitemap-lastmod';
import { gitAt, writeLastmodRecord } from './sitemap-lastmod-build';
import {
  app,
  build,
  commit,
  copied,
  datesIn,
  FIRST,
  git,
  HOME,
  installed,
  leftOver,
  PRICES,
  page,
  root,
  SECOND,
  tree,
  useDatedApp,
} from './sitemap-lastmod-build-fixture';

useDatedApp();

describe("x build --target docker, seo.sitemap.lastmod: 'git'", () => {
  test('the image dates each page by its commit, and the next build moves none of them', async () => {
    await app('git');
    for (const name of ['one', 'two']) {
      const image = join(tree.path, name);
      const { result, warnings } = await build(image);
      expect([result.ok, warnings]).toEqual([true, undefined]);
      expect(datesIn(image)).toEqual([FIRST, SECOND]);
    }
    // The record was the image's: nothing of it is left to commit.
    expect(await git(root, FIRST, 'status', '--porcelain')).toBe('');
  });

  test('a page committed while it is being dated has no date, never the one before', async () => {
    await app('git');
    await loadApp(root);
    const asked = gitAt(root, (argv, options) => exec(argv, { ...options, env: tree.gitEnv }));
    await writeLastmodRecord(root, IMAGE_RECORD, async (argv) => {
      const said = await asked(argv);
      if (argv.includes(HOME)) await commit(SECOND, HOME, page('Home, again'));
      return said;
    });
    const image = join(tree.path, 'image');
    await copied(root, image);
    expect(datesIn(image)).toEqual([undefined, SECOND]);
  });

  // The image is given the edited bytes, and no commit is the date of those.
  test('a page edited and not committed has no date, staged or not', async () => {
    await app('git');
    for (const stage of [false, true]) {
      await Bun.write(join(root, HOME), page('Home, unfinished'));
      if (stage) await git(root, SECOND, 'add', '-A');
      const image = join(tree.path, `image-${String(stage)}`);
      expect((await build(image)).result.ok).toBe(true);
      expect(datesIn(image)).toEqual([undefined, SECOND]);
    }
  });

  // Whatever is saved while git is asked, the bytes that were read are what the commit has to hold.
  test('a page unfinished when it was read has no date, though it was whole when git was asked', async () => {
    await app('git');
    await loadApp(root);
    const asked = gitAt(root, (argv, options) => exec(argv, { ...options, env: tree.gitEnv }));
    await Bun.write(join(root, HOME), page('Home, unfinished'));
    const real = Bun.file;
    const read = spyOn(Bun, 'file').mockImplementation(((path: string) => {
      const file = real(path);
      if (path !== join(root, HOME)) return file;
      // As its commit has it from the end of this read on, for git and for a second read.
      const bytes = async () => {
        const held = await real(path).bytes();
        await Bun.write(path, page('Home'));
        return held;
      };
      return Object.assign(file, { bytes });
    }) as typeof Bun.file);
    try {
      expect(await writeLastmodRecord(root, IMAGE_RECORD, asked)).toEqual({
        pages: [{ file: PRICES, lastmod: SECOND }],
        undated: [HOME],
      });
    } finally {
      read.mockRestore();
    }
    expect(await Bun.file(join(root, HOME)).text()).toBe(page('Home'));
  });

  test('a checkout that writes CRLF dates its pages as any other', async () => {
    await app('git');
    await git(root, FIRST, 'config', 'core.autocrlf', 'true');
    await Bun.file(join(root, HOME)).delete();
    await git(root, FIRST, 'checkout', '-q', '--', HOME);
    expect(await Bun.file(join(root, HOME)).text()).toContain('\r\n');
    const image = join(tree.path, 'image');
    expect((await build(image)).result.ok).toBe(true);
    expect(datesIn(image)).toEqual([FIRST, SECOND]);
  });

  test('a failed build leaves no record behind', async () => {
    await app('git');
    expect((await build(join(tree.path, 'image'), root, 'down')).result.ok).toBe(false);
    expect(await Bun.file(join(root, IMAGE_RECORD)).exists()).toBe(false);
  });

  test('a shallow clone records nothing and says so once', async () => {
    await app('git');
    const clone = join(tree.path, 'clone');
    await git(tree.path, FIRST, 'clone', '-q', '--depth', '1', `file://${root}`, clone);
    await installed(clone);
    // What a build killed in this clone would have left: it is not this one's to hand on.
    await Bun.write(join(clone, IMAGE_RECORD), '{}');
    const image = join(tree.path, 'image');
    const { result, warnings } = await build(image, clone);
    expect(result.ok).toBe(true);
    expect(warnings).toEqual([expect.stringMatching(/shallow.* — fix: git fetch --unshallow$/)]);
    expect(result.lines?.filter((line) => line.includes('shallow'))).toHaveLength(1);
    expect(await Bun.file(join(image, IMAGE_RECORD)).exists()).toBe(false);
    expect(datesIn(image)).toEqual([undefined, undefined]);
  });

  // A record without the page would read as a page nobody committed.
  test('a page git does not answer for leaves the image no dates, and the build names it', async () => {
    await app('git');
    const image = join(tree.path, 'image');
    const { result, warnings } = await build(image, root, 'up', 'docker', PRICES);
    expect(result.ok).toBe(true);
    expect(warnings).toEqual([
      expect.stringMatching(new RegExp(`failed for ${PRICES},.* — fix: git .*log .*-- ${PRICES} `)),
    ]);
    expect(await Bun.file(join(image, IMAGE_RECORD)).exists()).toBe(false);
  });

  test('a static export from a shallow clone says so too: it reads git itself', async () => {
    await app('git');
    await commit(SECOND, 'apps/web/prerender.ts', 'export {};\n');
    const clone = join(tree.path, 'clone');
    await git(tree.path, FIRST, 'clone', '-q', '--depth', '1', `file://${root}`, clone);
    await installed(clone);
    const { warnings } = await build(join(tree.path, 'image'), clone, 'up', 'static');
    expect(warnings).toEqual([expect.stringContaining('shallow')]);
    expect((await build(join(tree.path, 'image'), root, 'up', 'static')).warnings).toBeUndefined();
  });

  test('a config that does not load dates nothing, and the build says why', async () => {
    await app('git');
    await Bun.write(join(root, 'app.config.ts'), "throw new TypeError('no such setting');\n");
    // Nor has it those of a build that was killed.
    await Bun.write(join(root, IMAGE_RECORD), leftOver());
    const image = join(tree.path, 'image');
    const { warnings } = await build(image);
    expect(warnings).toEqual([expect.stringContaining('no such setting')]);
    expect(datesIn(image)).toEqual([undefined, undefined]);
  });

  test('any other source asks git nothing and writes nothing', async () => {
    await app('mtime');
    const image = join(tree.path, 'image');
    const { result, asked, warnings } = await build(image);
    expect([result.ok, warnings]).toEqual([true, undefined]);
    expect(asked.filter((line) => line.startsWith('git'))).toEqual([]);
    expect(await Bun.file(join(image, IMAGE_RECORD)).exists()).toBe(false);
  });
});
