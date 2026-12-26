// `x build` with `seo.sitemap.lastmod: 'git'`, end to end but for the daemon: a real repository, the
// real command, and a `docker build` that does what `COPY . .` does. The dates in the image are
// git's, whether `x` built it or only recorded them for a builder it does not run.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
// why: Bun has no recursive copy and creates no directory by itself.
import { cp, mkdir } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { clearRoutes } from '@ultimat3/render';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { loadApp } from './app-load';
import { REQUIRED_BUN } from './app-root';
import { buildCommand } from './cmd-build';
import type { CommandContext } from './command';
import type { Runner } from './exec';
import { exec } from './exec';
import { linkOnce } from './link-fixture';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { workspaceRoot } from './scaffold-typecheck-fixture';
import { siteSeo } from './site-seo';
import { LASTMOD_RECORD, lastmodOf, resetLastmodCache } from './sitemap-lastmod';
import { gitAt, writeLastmodRecord } from './sitemap-lastmod-build';
import { imageRules } from './templates/guard-dockerignore-rules';
import { names } from './templates/naming';
import { containerFiles } from './templates/scaffold-container';

const HOME = 'apps/web/site/page.tsx';
const PRICES = 'apps/web/site/prices/page.tsx';
const FIRST = '2026-01-02T03:04:05.000Z';
const SECOND = '2026-03-04T05:06:07.000Z';

const page = (title: string): string => `import { defineRoute } from '@ultimat3/render';
export const config = defineRoute({
  render: 'ssr', hydrate: 'never', offline: 'network-only',
  meta: () => ({ title: '${title}', description: 'a page' }),
});
export const Page = () => '${title}';
`;

let tree: TempTree;
let root = '';
beforeEach(() => {
  clearRoutes();
  resetLastmodCache();
  tree = tempTree('lastmod-build-');
  root = join(tree.path, 'app');
});
afterEach(async () => {
  clearRoutes();
  resetLastmodCache();
  await tree.dispose();
});

const git = async (cwd: string, date: string, ...args: readonly string[]): Promise<string> => {
  const env = { ...tree.gitEnv, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date };
  const done = await exec(['git', ...args], { cwd, env });
  if (!done.ok) expect.unreachable(`git ${args.join(' ')}: ${done.stderr}`);
  return done.stdout;
};

const commit = async (date: string, file: string, text: string): Promise<void> => {
  await Bun.write(join(root, file), text);
  await git(root, date, 'add', '-A');
  await git(root, date, '-c', 'commit.gpgsign=false', 'commit', '-qm', file);
};

/** The two packages the fixture imports, where an install would have put them. */
const installed = async (dir: string): Promise<void> => {
  await mkdir(join(dir, 'node_modules/@ultimat3'), { recursive: true });
  for (const name of ['core', 'render']) {
    linkOnce(join(workspaceRoot(), 'packages', name), join(dir, 'node_modules/@ultimat3', name));
  }
};

/** An app of two pages, `/` committed first and `/prices` later. */
const app = async (lastmod: string): Promise<void> => {
  await Bun.write(
    join(root, 'app.config.ts'),
    `import { defineConfig } from '@ultimat3/core';
export const config = defineConfig({ name: 'dated', seo: { sitemap: { lastmod: '${lastmod}' } } });
`,
  );
  await Bun.write(join(root, 'package.json'), '{"name":"dated","version":"1.0.0"}\n');
  await Bun.write(join(root, 'docker/Dockerfile'), 'FROM scratch\n');
  await Bun.write(join(root, '.gitignore'), 'node_modules\n');
  await installed(root);
  await git(root, FIRST, 'init', '-q');
  await commit(FIRST, HOME, page('Home'));
  await commit(SECOND, PRICES, page('Prices'));
};

/** What an image holds of a tree: no install, no history. */
const copied = (from: string, image: string): Promise<void> =>
  cp(from, image, {
    recursive: true,
    filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
  });

/** Every program for real, but one `git`, which ends as one killed does: a file's `log`, or `which`. */
const gitButFor =
  (which?: string): Runner =>
  async (argv, options) =>
    which !== undefined &&
    (argv[1] === 'log' ? argv.at(-1) === which : argv.slice(1).join(' ').startsWith(which))
      ? { command: argv, code: 128, ok: false, stdout: '', stderr: 'fatal: ', durationMs: 1 }
      : exec(argv, { ...options, env: tree.gitEnv });

/** `x build`, whose `docker build` copies the context as the Dockerfile's `COPY . .` does. */
const build = async (
  image: string,
  from = root,
  daemon: 'up' | 'down' = 'up',
  target = 'docker',
  unanswered?: string,
) => {
  const asked: string[] = [];
  const runner: Runner = async (argv, options) => {
    asked.push(argv.join(' '));
    if (argv[0] !== 'docker') return gitButFor(unanswered)(argv, options);
    const done = { command: argv, stdout: '', stderr: '', durationMs: 1 };
    if (daemon === 'down') return { ...done, code: 1, ok: false };
    await copied(from, image);
    return { ...done, code: 0, ok: true };
  };
  const context: CommandContext = {
    args: parseArgs(['build', '--target', target, '--no-preflight'], SPECS),
    cwd: from,
    runner,
    env: {},
    bunVersion: REQUIRED_BUN,
  };
  const result = await buildCommand.run(context);
  return { result, asked, warnings: (result.data as { warnings?: string[] }).warnings };
};

/** The dates the image's web role writes: a process of its own, so nothing is remembered. */
const datesIn = (image: string) => {
  resetLastmodCache();
  return [lastmodOf(HOME, 'git', image), lastmodOf(PRICES, 'git', image)];
};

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
    await writeLastmodRecord(root, async (argv) => {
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
      expect(await writeLastmodRecord(root, asked)).toEqual({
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
    expect(await Bun.file(join(root, LASTMOD_RECORD)).exists()).toBe(false);
  });

  test('a shallow clone records nothing and says so once', async () => {
    await app('git');
    const clone = join(tree.path, 'clone');
    await git(tree.path, FIRST, 'clone', '-q', '--depth', '1', `file://${root}`, clone);
    await installed(clone);
    // What a build killed in this clone would have left: it is not this one's to hand on.
    await Bun.write(join(clone, LASTMOD_RECORD), '{}');
    const image = join(tree.path, 'image');
    const { result, warnings } = await build(image, clone);
    expect(result.ok).toBe(true);
    expect(warnings).toEqual([expect.stringMatching(/shallow.* — fix: git fetch --unshallow$/)]);
    expect(result.lines?.filter((line) => line.includes('shallow'))).toHaveLength(1);
    expect(await Bun.file(join(image, LASTMOD_RECORD)).exists()).toBe(false);
    expect(datesIn(image)).toEqual([undefined, undefined]);
  });

  // A record without the page would read as a page nobody committed.
  test('a page git does not answer for leaves the image no dates, and the build names it', async () => {
    await app('git');
    const image = join(tree.path, 'image');
    const { result, warnings } = await build(image, root, 'up', 'docker', PRICES);
    expect(result.ok).toBe(true);
    expect(warnings).toEqual([
      expect.stringMatching(new RegExp(`failed for ${PRICES},.* — fix: git log .*-- ${PRICES} `)),
    ]);
    expect(await Bun.file(join(image, LASTMOD_RECORD)).exists()).toBe(false);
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
    const { warnings } = await build(join(tree.path, 'image'));
    expect(warnings).toEqual([expect.stringContaining('no such setting')]);
  });

  test('any other source asks git nothing and writes nothing', async () => {
    await app('mtime');
    const image = join(tree.path, 'image');
    const { result, asked, warnings } = await build(image);
    expect([result.ok, warnings]).toEqual([true, undefined]);
    expect(asked.filter((line) => line.startsWith('git'))).toEqual([]);
    expect(await Bun.file(join(image, LASTMOD_RECORD)).exists()).toBe(false);
  });
});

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

  /** The context `docker/build-push-action` sends for `context: .`, by the ignore file of `x new`. */
  const sent = async (image: string, from = root): Promise<void> => {
    const ignore = containerFiles(names('dated')).find((file) => file.path.endsWith('ignore'));
    const letInBy = imageRules(String(ignore?.contents));
    await cp(from, image, {
      recursive: true,
      filter: (path) => path === from || letInBy(path.slice(from.length + 1)) !== undefined,
    });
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
    await sent(image);
    expect(await sitemapIn(image)).toEqual([
      ['https://dated.test', FIRST],
      ['https://dated.test/prices', SECOND],
    ]);
  });

  test('without it the same context has no date to give', async () => {
    await app('git');
    // The command loads the app, so the pages listed below are its own.
    await record();
    await Bun.file(join(root, LASTMOD_RECORD)).delete();
    const image = join(tree.path, 'image');
    await sent(image);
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
        fix: expect.stringMatching(new RegExp(`^git log -1 .*-- ${HOME} {3}# `)),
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
