// `x build --target docker` with `seo.sitemap.lastmod: 'git'`, end to end but for the daemon: a real
// repository, the real command, and a `docker build` that does what `COPY . .` does. The dates in
// the image are git's, the next build moves none of them, and the source tree is left as it was.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no recursive copy and creates no directory by itself.
import { cp, mkdir, rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { clearRoutes } from '@ultimat3/render';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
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

/** `x build`, whose `docker build` copies the context as the Dockerfile's `COPY . .` does. */
const build = async (
  image: string,
  from = root,
  daemon: 'up' | 'down' = 'up',
  target = 'docker',
) => {
  const asked: string[] = [];
  const runner: Runner = async (argv, options) => {
    asked.push(argv.join(' '));
    if (argv[0] !== 'docker') return exec(argv, { ...options, env: tree.gitEnv });
    const done = { command: argv, stdout: '', stderr: '', durationMs: 1 };
    if (daemon === 'down') return { ...done, code: 1, ok: false };
    await cp(from, image, {
      recursive: true,
      filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
    });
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

const prepare = async (from = root) => {
  const asked: string[] = [];
  const runner: Runner = async (argv, options) => {
    asked.push(argv.join(' '));
    expect(argv[0]).toBe('git');
    return exec(argv, { ...options, env: tree.gitEnv });
  };
  const result = await buildCommand.run({
    args: parseArgs(['build', '--sitemap-lastmod-only', '--json'], SPECS),
    cwd: from, runner, env: {}, bunVersion: REQUIRED_BUN,
  });
  return { result, asked };
};

describe('external builder lastmod preparation', () => {
  test('retains repeatable dates in path context without a Dockerfile or a builder', async () => {
    await app('git');
    await rm(join(root, 'docker'), { recursive: true });
    let record = '';
    for (const name of ['one', 'two']) {
      const { result } = await prepare();
      expect(result.ok).toBe(true);
      expect(result.data).toMatchObject({ artifact: join(root, LASTMOD_RECORD) });
      expect(result.summary).not.toContain('built docker');
      const text = await Bun.file(join(root, LASTMOD_RECORD)).text();
      if (record !== '') expect(text).toBe(record);
      record = text;
      const image = join(tree.path, name);
      await cp(root, image, {
        recursive: true,
        filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
      });
      expect(await Bun.file(join(image, '.git/HEAD')).exists()).toBe(false);
      resetLastmodCache();
      const seo = await siteSeo({
        baseUrl: 'https://dated.example', environment: 'production', root: image,
        sitemap: { extra: [], lastmod: 'git' }, llms: false,
      });
      const pairs = [...(seo.sitemaps[0]?.xml ?? '').matchAll(
        /<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g,
      )].map((match) => [match[1], match[2]]);
      expect(pairs).toEqual([
        ['https://dated.example', FIRST],
        ['https://dated.example/prices', SECOND],
      ]);
    }
  });

  test('shallow preparation removes stale dates with ordinary warning parity', async () => {
    await app('git');
    const clone = join(tree.path, 'clone');
    await git(tree.path, FIRST, 'clone', '-q', '--depth', '1', `file://${root}`, clone);
    await installed(clone);
    await Bun.write(join(clone, LASTMOD_RECORD), '{}');
    const { result } = await prepare(clone);
    expect(result.ok).toBe(true);
    const { warnings } = await build(join(tree.path, 'image'), clone);
    expect(result.data).toEqual({ target: 'docker', sitemapLastmodOnly: true, warnings });
    expect(result.summary).toContain('nothing written');
    expect(result.lines?.filter((line) => line.includes('git fetch --unshallow'))).toHaveLength(1);
    expect(await Bun.file(join(clone, LASTMOD_RECORD)).exists()).toBe(false);
  });

  test('non-git settings write nothing and invoke nothing', async () => {
    await app('mtime');
    const { result, asked } = await prepare();
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('nothing written');
    expect(result.data).not.toHaveProperty('artifact');
    expect(asked).toEqual([]);
    expect(await Bun.file(join(root, LASTMOD_RECORD)).exists()).toBe(false);
  });

  test('a failed route load refuses a partial record and removes stale dates', async () => {
    await app('git');
    await Bun.write(join(root, LASTMOD_RECORD), '{}');
    await Bun.write(join(root, PRICES), "throw new TypeError('broken page');\n");
    const { result, asked } = await prepare();
    expect(result.ok).toBe(false);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.data).not.toHaveProperty('artifact');
    expect(asked).toEqual([]);
    expect(await Bun.file(join(root, LASTMOD_RECORD)).exists()).toBe(false);
  });
});

test('a failed config load warns without a record or subprocess, like ordinary builds', async () => {
  await app('git');
  await Bun.write(join(root, 'app.config.ts'), "throw new TypeError('broken config');\n");
  const { result, asked } = await prepare();
  expect(result.ok).toBe(true);
  expect(result.data).toMatchObject({ warnings: [expect.stringContaining('broken config')] });
  expect(result.summary).toContain('nothing written');
  expect(result.data).not.toHaveProperty('artifact');
  expect(asked).toEqual([]);
  expect(await Bun.file(join(root, LASTMOD_RECORD)).exists()).toBe(false);
});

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
