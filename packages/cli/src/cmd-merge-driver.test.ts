// `x merge-driver install` where the worktrees of one clone share `.git/config`: a value that is
// already right is not written, and a lock another run holds is waited out, never reported as a
// failure to set what that run just set. Git is real here: the lock file is git's own promise.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun has no rename, which is how git itself releases a config lock.
import { renameSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { REQUIRED_BUN } from './app-root';
import { mergeDriverCommand } from './cmd-merge-driver';
import type { Runner } from './exec';
import { exec } from './exec';
import { driverConfig } from './merge-driver-config';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const trees: TempTree[] = [];
afterEach(async () => {
  await Promise.all(trees.splice(0).map((tree) => tree.dispose()));
});

/** A clone with one commit, and every git call this file makes held to that tree's environment. */
async function clone() {
  const tree = tempTree('x-merge-driver-');
  trees.push(tree);
  const root = join(tree.path, 'main');
  const runner: Runner = (argv, options) => exec(argv, { ...options, env: tree.gitEnv });
  const git = async (...args: string[]): Promise<string> => {
    const done = await runner(['git', ...args], { cwd: tree.path });
    if (!done.ok) expect.unreachable(`git ${args.join(' ')}: ${done.stderr}`);
    return done.stdout;
  };
  await git('init', '-q', root);
  await git('-C', root, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'one');
  const settings = async (): Promise<readonly string[]> =>
    Promise.all(driverConfig('').map(([key]) => git('-C', root, 'config', '--get-all', key)));
  return { tree, root, runner, git, settings, lock: join(root, '.git/config.lock') };
}

const EXPECTED = driverConfig('').map(([, value]) => `${value}\n`);

const install = (cwd: string, runner: Runner) =>
  mergeDriverCommand.run({
    args: parseArgs(['merge-driver', 'install'], SPECS),
    cwd,
    runner,
    env: {},
    bunVersion: REQUIRED_BUN,
  });

describe('x merge-driver install', () => {
  test('eight worktrees of one clone install at once: every run succeeds, each value is there once', async () => {
    const { tree, root, runner, git, settings } = await clone();
    const checkouts = [root];
    for (let i = 1; i < 8; i += 1) {
      const path = join(tree.path, `wt-${String(i)}`);
      await git('-C', root, 'worktree', 'add', '-q', '--detach', path);
      checkouts.push(path);
    }
    // Several rounds from an empty config: one round can happen not to collide.
    for (let round = 0; round < 5; round += 1) {
      const results = await Promise.all(checkouts.map((cwd) => install(cwd, runner)));
      expect(results.flatMap((result) => result.findings ?? [])).toEqual([]);
      expect(results.every((result) => result.ok)).toBe(true);
      expect(await settings()).toEqual(EXPECTED);
      for (const name of ['x-generated', 'x-registry']) {
        await git('-C', root, 'config', '--remove-section', `merge.${name}`);
      }
    }
  }, 60_000);

  test('a repeated install writes nothing, so a lock someone else holds does not stop it', async () => {
    const { root, runner, lock } = await clone();
    expect((await install(root, runner)).ok).toBe(true);
    await Bun.write(lock, '');
    const asked: string[] = [];
    const watched: Runner = (argv, options) => {
      asked.push(argv.join(' '));
      return runner(argv, options);
    };
    expect(await install(root, watched)).toMatchObject({ ok: true, data: { installed: true } });
    expect(
      asked.filter((line) => line.startsWith('git config') && !line.includes('--get')),
    ).toEqual([]);
  });

  test('a value that differs is replaced', async () => {
    const { root, runner, git, settings } = await clone();
    await git('-C', root, 'config', 'merge.x-registry.driver', 'an older command');
    expect((await install(root, runner)).ok).toBe(true);
    expect(await settings()).toEqual(EXPECTED);
  });

  test('a lock lost to a run that wrote the same values is success', async () => {
    const { root, runner, git, lock, settings } = await clone();
    // The other run: it holds the lock with the finished config in it, and commits by renaming.
    const config = join(root, '.git/config');
    const before = await Bun.file(config).text();
    expect((await install(root, runner)).ok).toBe(true);
    const finished = await Bun.file(config).text();
    await Bun.write(config, before);
    await Bun.write(lock, finished);
    let refused = 0;
    const racing: Runner = async (argv, options) => {
      const done = await runner(argv, options);
      if (done.code === 255) {
        refused += 1;
        if (refused === 1) renameSync(lock, config);
      }
      return done;
    };
    expect((await install(root, racing)).ok).toBe(true);
    // Refused once, and the re-read ended it: nothing was written over the other run's config.
    expect(refused).toBe(1);
    expect(await Bun.file(config).text()).toBe(finished);
    expect(await settings()).toEqual(EXPECTED);
    expect(await git('-C', root, 'status', '--porcelain')).toBe('');
  });

  test('a lock no one releases is a failure in bounded time, naming the file to remove', async () => {
    const { root, runner, lock } = await clone();
    await Bun.write(lock, '');
    // As git 2.56 answers a held lock, whichever git this machine has.
    const waiting: Runner = async (argv, options) => {
      const done = await runner(argv, options);
      // real-clock: the wait under test is measured in it, git being another process
      if (done.code === 255) await Bun.sleep(1_000);
      return done;
    };
    const started = Bun.nanoseconds();
    const result = await install(root, waiting);
    expect((Bun.nanoseconds() - started) / 1e6).toBeLessThan(15_000);
    expect(result.ok).toBe(false);
    const [finding] = result.findings ?? [];
    expect(finding?.code).toBe('X_MERGE_DRIVER_UNSET');
    expect(finding?.cause).toContain('could not lock config file');
    expect(finding?.fix).toContain('config.lock');
    // The fix as printed closes it.
    const fixed = await runner(['sh', '-c', (finding?.fix ?? '').split('   #')[0] as string], {
      cwd: root,
    });
    expect(fixed.ok).toBe(true);
    expect((await install(root, runner)).ok).toBe(true);
  }, 30_000);
});
