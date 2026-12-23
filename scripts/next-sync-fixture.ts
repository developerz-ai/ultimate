// A throwaway origin with `main` and `next`, and a clone standing in for the checkout, for the
// next-sync suites: the script's own and the workflow steps'. Every git here runs in the temp tree's
// environment, so no hook's GIT_* and no user's config leaks in.

import { expect } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { TEMP_TREE_GIT_ENV } from '../packages/testing/src/temp-tree';
import { type RunResult, run } from './lib/run';

export const fixtureEnv = (): Record<string, string | undefined> => ({
  ...Bun.env,
  ...TEMP_TREE_GIT_ENV,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
});

export type Files = Readonly<Record<string, string>>;

export interface SyncRepos {
  readonly origin: string;
  readonly work: string;
  /** git in `cwd`, asserted to have run. */
  readonly g: (cwd: string, ...args: string[]) => Promise<string>;
  /** Commits `files` over `branch`'s tip and pushes it; an empty text deletes the file. */
  readonly push: (branch: string, message: string, files: Files) => Promise<string>;
  readonly exec: (command: readonly string[]) => Promise<RunResult>;
}

/** `main` and `next` at one commit holding `files`; the clone is on `main`. */
export async function syncRepos(dir: string, files: Files): Promise<SyncRepos> {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const g = async (cwd: string, ...args: string[]): Promise<string> => {
    const out = await run(['git', ...args], { cwd, env: fixtureEnv() });
    expect({ args, ok: out.ok, output: out.output }).toMatchObject({ args, ok: true });
    return out.output.trim();
  };
  const commit = async (message: string, changed: Files): Promise<void> => {
    for (const [path, text] of Object.entries(changed)) {
      if (text === '') await g(work, 'rm', '--quiet', path);
      else await Bun.write(join(work, path), text);
    }
    await g(work, 'add', '-A');
    await g(work, 'commit', '--quiet', '-m', message);
  };
  await g(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  await g(dir, 'clone', '--quiet', origin, work);
  await commit('one', files);
  await g(work, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main', 'HEAD:refs/heads/next');
  const push = async (branch: string, message: string, changed: Files): Promise<string> => {
    await g(work, 'fetch', '--quiet', 'origin');
    await g(work, 'switch', '--quiet', '--detach', `origin/${branch}`);
    await commit(message, changed);
    await g(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
    const sha = await g(work, 'rev-parse', 'HEAD');
    await g(work, 'switch', '--quiet', 'main');
    return sha;
  };
  const exec = (command: readonly string[]): Promise<RunResult> =>
    run(command, { cwd: work, env: fixtureEnv() });
  return { origin, work, g, push, exec };
}
