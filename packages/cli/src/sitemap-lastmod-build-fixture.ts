// The app of two dated pages both ways of `x build` are tested with: a real repository, the real
// command, and a `docker build` that does what `COPY . .` does.

import { afterEach, beforeEach, expect } from 'bun:test';
// why: Bun has no recursive copy and creates no directory by itself.
import { cp, mkdir } from 'node:fs/promises';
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
import { lastmodOf, resetLastmodCache, revisionOf } from './sitemap-lastmod';
import { imageRules } from './templates/guard-dockerignore-rules';
import { names } from './templates/naming';
import { containerFiles } from './templates/scaffold-container';

export const HOME = 'apps/web/site/page.tsx';
export const PRICES = 'apps/web/site/prices/page.tsx';
export const FIRST = '2026-01-02T03:04:05.000Z';
export const SECOND = '2026-03-04T05:06:07.000Z';

export const page = (title: string): string => `import { defineRoute } from '@ultimat3/render';
export const config = defineRoute({
  render: 'ssr', hydrate: 'never', offline: 'network-only',
  meta: () => ({ title: '${title}', description: 'a page' }),
});
export const Page = () => '${title}';
`;

/** The tree of the test that runs, and the app in it. */
export let tree: TempTree;
export let root = '';

/** Called once by each test file: a module is loaded once however many files share it. */
export const useDatedApp = (): void => {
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
};

export const git = async (
  cwd: string,
  date: string,
  ...args: readonly string[]
): Promise<string> => {
  const env = { ...tree.gitEnv, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date };
  const done = await exec(['git', ...args], { cwd, env });
  if (!done.ok) expect.unreachable(`git ${args.join(' ')}: ${done.stderr}`);
  return done.stdout;
};

export const commit = async (date: string, file: string, text: string): Promise<void> => {
  await Bun.write(join(root, file), text);
  await git(root, date, 'add', '-A');
  await git(root, date, '-c', 'commit.gpgsign=false', 'commit', '-qm', file);
};

/** The two packages the fixture imports, where an install would have put them. */
export const installed = async (dir: string): Promise<void> => {
  await mkdir(join(dir, 'node_modules/@ultimat3'), { recursive: true });
  for (const name of ['core', 'render']) {
    linkOnce(join(workspaceRoot(), 'packages', name), join(dir, 'node_modules/@ultimat3', name));
  }
};

/** An app of two pages, `/` committed first and `/prices` later. */
export const app = async (lastmod: string): Promise<void> => {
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

/** The record of a build that was killed: another day's date, for the bytes `/` has. */
export const leftOver = (): string =>
  JSON.stringify({ [HOME]: { date: SECOND, revision: revisionOf(page('Home')) } });

/** What an image holds of a tree: what the ignore file of `x new` lets into the build context. */
export const copied = (from: string, image: string): Promise<void> => {
  const ignore = containerFiles(names('dated')).find((file) => file.path.endsWith('ignore'));
  const letInBy = imageRules(String(ignore?.contents));
  return cp(from, image, {
    recursive: true,
    filter: (path) => path === from || letInBy(path.slice(from.length + 1)) !== undefined,
  });
};

/** Every program for real, but one `git`, which ends as one killed does: a file's `log`, or `which`. */
export const gitButFor =
  (which?: string): Runner =>
  async (argv, options) =>
    which !== undefined &&
    (argv.includes('log') ? argv.at(-1) === which : argv.slice(1).join(' ').startsWith(which))
      ? { command: argv, code: 128, ok: false, stdout: '', stderr: 'fatal: ', durationMs: 1 }
      : exec(argv, { ...options, env: tree.gitEnv });

/** `x build`, whose `docker build` copies the context as the Dockerfile's `COPY . .` does. */
export const build = async (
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
    // The client answers for its version with no daemon, and copies nothing.
    if (!argv.includes('build')) return { ...done, code: 0, ok: true };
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
export const datesIn = (image: string) => {
  resetLastmodCache();
  return [lastmodOf(HOME, 'git', image), lastmodOf(PRICES, 'git', image)];
};
