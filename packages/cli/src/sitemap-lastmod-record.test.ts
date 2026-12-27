// `x build --record-lastmod`: the dates `x` records for a builder it does not run are the ones an
// image of `x`'s own would hold, and a page it cannot date is refused by name.

import { describe, expect, test } from 'bun:test';
// why: Bun has no recursive copy and creates no directory by itself.
import { cp, mkdir } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { buildCommand } from './cmd-build';
import type { CommandContext } from './command';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { siteSeo } from './site-seo';
import { IMAGE_RECORD, LASTMOD_RECORD, lastmodOf, resetLastmodCache } from './sitemap-lastmod';
import {
  app,
  build,
  commit,
  copied,
  datesIn,
  FIRST,
  git,
  gitButFor,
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

describe('x build --record-lastmod, for an image x does not build', () => {
  /** The command, and every program it ran. Nothing here may reach a daemon. */
  const record = async (from = root, unanswered?: string) => {
    const asked: string[] = [];
    const context: CommandContext = {
      args: parseArgs(['build', '--record-lastmod'], SPECS),
      cwd: from,
      runner: async (argv, options) => {
        asked.push(argv.join(' '));
        return gitButFor(unanswered)(argv, options);
      },
      env: {},
      bunVersion: REQUIRED_BUN,
    };
    return { result: await buildCommand.run(context), asked };
  };

  /** `[<loc>, <lastmod>]` for each `<url>` the image's web role writes. */
  const sitemapIn = async (image: string) => {
    resetLastmodCache();
    const { sitemaps } = await siteSeo({
      baseUrl: 'https://dated.test',
      environment: 'production',
      sitemap: { extra: [], lastmod: 'git' },
      root: image,
    });
    return (sitemaps[0]?.xml ?? '')
      .split('<url>')
      .slice(1)
      .map((url) => [/<loc>([^<]+)</.exec(url)?.[1], /<lastmod>([^<]+)</.exec(url)?.[1]])
      .sort();
  };

  test('a context sent after it dates every page of the sitemap by its commit', async () => {
    await app('git');
    const { result, asked } = await record();
    expect([result.ok, result.findings ?? []]).toEqual([true, []]);
    expect(result.data).toMatchObject({
      artifact: LASTMOD_RECORD,
      pages: [
        { file: HOME, lastmod: FIRST },
        { file: PRICES, lastmod: SECOND },
      ],
    });
    // It builds nothing and runs no gate: git is the one program asked.
    expect(asked.filter((line) => !line.startsWith('git '))).toEqual([]);

    const image = join(tree.path, 'image');
    await copied(root, image);
    expect(await sitemapIn(image)).toEqual([
      ['https://dated.test', FIRST],
      ['https://dated.test/prices', SECOND],
    ]);
  });

  test('a docker build of x beside it takes its own record away, and leaves this one', async () => {
    await app('git');
    await record();
    const kept = Bun.file(join(root, LASTMOD_RECORD));
    const written = await kept.text();
    // Its dates are older news than the build's own, which the image reads first.
    await Bun.write(join(root, LASTMOD_RECORD), written.replaceAll(FIRST, SECOND));
    const image = join(tree.path, 'image');
    expect((await build(image)).result.ok).toBe(true);
    expect(datesIn(image)).toEqual([FIRST, SECOND]);
    expect(await kept.text()).toBe(written.replaceAll(FIRST, SECOND));
    expect(await git(root, FIRST, 'status', '--porcelain')).toBe(`?? ${LASTMOD_RECORD}\n`);
  });

  test('a page the build of an image leaves undated stays so, whatever this record says of it', async () => {
    await app('git');
    await record();
    // Deleted in one commit and put back byte for byte: no commit has it now.
    await git(root, SECOND, 'rm', '-q', HOME);
    await git(root, SECOND, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'gone');
    await Bun.write(join(root, HOME), page('Home'));
    const image = join(tree.path, 'image');
    expect((await build(image)).result.ok).toBe(true);
    expect(datesIn(image)).toEqual([undefined, SECOND]);
  });

  test('what a killed docker build left is not in the context sent after it', async () => {
    await app('git');
    await Bun.write(join(root, IMAGE_RECORD), leftOver());
    await record();
    const image = join(tree.path, 'image');
    await copied(root, image);
    expect(datesIn(image)).toEqual([FIRST, SECOND]);
  });

  // git reads `[slug]` as one of four letters, and `s` is one of them.
  test('a page under [slug] has its own date, not that of a newer page beside it', async () => {
    await app('git');
    const [slug, letter] = ['[slug]', 's'].map((name) => `apps/web/site/blog/${name}/page.tsx`);
    await commit(FIRST, String(slug), page('A post'));
    await commit(SECOND, String(letter), page('The letter s'));
    const { result } = await record();
    expect((result.data as { pages: unknown }).pages).toContainEqual({
      file: slug,
      lastmod: FIRST,
    });
    resetLastmodCache();
    expect(lastmodOf(String(slug), 'git', root)).toBe(FIRST);
  });

  test('without it the same context has no date to give', async () => {
    await app('git');
    // The command loads the app, so the pages listed below are its own.
    await record();
    await Bun.file(join(root, LASTMOD_RECORD)).delete();
    const image = join(tree.path, 'image');
    await copied(root, image);
    expect(await sitemapIn(image)).toEqual([
      ['https://dated.test', undefined],
      ['https://dated.test/prices', undefined],
    ]);
  });

  test('a page nobody committed is named, with no date', async () => {
    await app('git');
    await Bun.write(join(root, 'apps/web/site/new/page.tsx'), page('New'));
    const { result } = await record();
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ undated: ['apps/web/site/new/page.tsx'] });
  });

  test('so is a page edited since its commit', async () => {
    await app('git');
    await Bun.write(join(root, HOME), page('Home, unfinished'));
    const { result } = await record();
    expect(result.data).toMatchObject({
      pages: [{ file: PRICES, lastmod: SECOND }],
      undated: [HOME],
    });
  });

  // A build that was killed, or a run before this one, left a record: no refusal may leave it to
  // the image, which would take its dates for this checkout's.
  const refused = async (from = root, unanswered?: string) => {
    await Bun.write(join(from, LASTMOD_RECORD), '{}');
    const { result } = await record(from, unanswered);
    expect(await Bun.file(join(from, LASTMOD_RECORD)).exists()).toBe(false);
    expect(result.ok).toBe(false);
    return result.findings?.map(({ code, cause, fix }) => ({ code, cause, fix }));
  };

  test('a shallow clone is refused as x build --target docker refuses it', async () => {
    await app('git');
    const clone = join(tree.path, 'clone');
    await git(tree.path, FIRST, 'clone', '-q', '--depth', '1', `file://${root}`, clone);
    await installed(clone);
    expect(await refused(clone)).toEqual([
      {
        code: 'X_BUILD_FAILED',
        cause: expect.stringContaining('this clone is shallow'),
        fix: 'git fetch --unshallow',
      },
    ]);
  });

  test('a tree with no history is refused, and the fix is this command', async () => {
    await app('git');
    const copy = join(tree.path, 'copy');
    await cp(root, copy, {
      recursive: true,
      filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
    });
    await installed(copy);
    expect(await refused(copy)).toEqual([
      {
        code: 'X_BUILD_FAILED',
        cause: expect.stringContaining('no git work tree'),
        fix: expect.stringMatching(/^x build --record-lastmod {3}# from a full clone/),
      },
    ]);
  });

  test.each([
    [
      "seo.sitemap.lastmod is 'mtime', so no process would read the dates git has: set it to 'git' in app.config.ts",
      "x build --record-lastmod   # with seo: { sitemap: { lastmod: 'git' } } in app.config.ts",
      async () => app('mtime'),
    ],
    [
      'no such setting',
      'x doctor --json',
      async () => {
        await app('git');
        await Bun.write(join(root, 'app.config.ts'), "throw new TypeError('no such setting');\n");
      },
    ],
  ])('dates nobody would read or could know are refused: %s', async (cause, fix, arrange) => {
    await arrange();
    expect(await refused()).toEqual([
      {
        code: 'X_BUILD_FAILED',
        cause: expect.stringContaining(cause),
        fix: expect.stringContaining(fix),
      },
    ]);
  });

  // Its path has a log, whose last commit is the one that took the old page away.
  test('and a page deleted in one commit and written again, until it is committed', async () => {
    await app('git');
    await git(root, SECOND, 'rm', '-q', HOME);
    await git(root, SECOND, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'gone');
    await Bun.write(join(root, HOME), page('Home, again'));
    const { result } = await record();
    expect(result.data).toMatchObject({
      pages: [{ file: PRICES, lastmod: SECOND }],
      undated: [HOME],
    });
  });

  test('nor has one written at the address a page was just moved from', async () => {
    await app('git');
    await mkdir(join(root, 'apps/web/site/home'), { recursive: true });
    await git(root, SECOND, 'mv', HOME, 'apps/web/site/home/page.tsx');
    await Bun.write(join(root, HOME), page('Another home'));
    const { result } = await record();
    expect(result.data).toMatchObject({
      pages: [{ file: PRICES, lastmod: SECOND }],
      undated: ['apps/web/site/home/page.tsx', HOME],
    });
  });

  test.each(['rev-parse --verify', 'ls-tree'])(
    'a git %s that failed is refused, not taken for a page nobody committed',
    async (question) => {
      await app('git');
      expect(await refused(root, question)).toEqual([
        {
          code: 'X_BUILD_FAILED',
          cause: expect.stringContaining(`git ${question.split(' ')[0]} failed`),
          fix: expect.stringMatching(new RegExp(`^git ${question} .* {3}# `)),
        },
      ]);
    },
  );

  test('a page git does not answer for is refused, and is no page nobody committed', async () => {
    await app('git');
    expect(await refused(root, HOME)).toEqual([
      {
        code: 'X_BUILD_FAILED',
        cause: expect.stringContaining(`git log failed for ${HOME},`),
        fix: expect.stringMatching(
          new RegExp(`^git --literal-pathspecs log -1 .*-- ${HOME} {3}# `),
        ),
      },
    ]);
  });

  // Its route would be missing from the record, and its page undated in an image that says nothing.
  test('a page that does not import is refused under its own finding', async () => {
    await app('git');
    await commit(SECOND, PRICES, "throw new TypeError('prices are down');\n");
    const findings = await refused();
    expect(findings?.map(({ cause }) => cause).join()).toContain('prices are down');
  });
});
