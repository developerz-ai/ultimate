// What the tests of `preflight.ts` run it over: a throwaway git repository, and what a step answered.

import { expect } from 'bun:test';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../packages/testing/src/temp-tree';
import type { RunResult } from './lib/run';
import { run } from './lib/run';
import { TOOLCHAIN_BINS } from './preflight-plan';

export const result = (output: string, code = 0): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 5,
  timedOut: false,
});

const trees = tempTrees();

/** For each file's `afterAll`. */
export const dropRepos = (): Promise<void> | void => trees.dispose();

export const git = async (cwd: string, ...args: string[]) => {
  const ran = await run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
  });
  if (!ran.ok) expect.unreachable(`git ${args.join(' ')}: ${ran.output}`);
};

export async function repo(): Promise<string> {
  const dir = trees.make('preflight-');
  await git(dir, 'init', '-q', '-b', 'work');
  for (const pkg of ['cli', 'core']) await Bun.write(`${dir}/packages/${pkg}/src/a.ts`, '1;\n');
  await Bun.write(`${dir}/packages/cli/src/a.test.ts`, '// beside a.ts\n');
  await Bun.write(`${dir}/docs/changelog/unreleased.md`, '# Unreleased\n');
  await Bun.write(`${dir}/.gitignore`, 'node_modules/\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'base');
  await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  // The toolchain an installed checkout has; untracked, as `node_modules` is.
  for (const bin of TOOLCHAIN_BINS) await Bun.write(`${dir}/${bin}`, '');
  return dir;
}
