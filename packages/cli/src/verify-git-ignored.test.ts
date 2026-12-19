// A test file under a git-ignored directory is not the app's suite: an app lost 20 minutes of gate
// to scratch copies under `tmp/` that `x verify` discovered and ran.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { TEMP_TREE_GIT_ENV, tempTrees } from '@ultimat3/testing';
import { discoverTests } from './test-select';
import { withoutGitIgnored } from './verify-git-ignored';
import { resetTestDiscovery, suiteFiles } from './verify-tests';

const git = (cwd: string, ...args: string[]): void => {
  const run = Bun.spawnSync(['git', '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd,
    stdout: 'ignore',
    stderr: 'ignore',
    // The trees' own git config: no background maintenance still writing when a tree is removed.
    env: { ...TEMP_TREE_GIT_ENV, PATH: Bun.env['PATH'] ?? '', HOME: cwd },
    // A wedged git must fail the fixture, never hold the suite.
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  if (run.exitCode !== 0) expect.unreachable(`git ${args.join(' ')} failed in the fixture`);
};

const trees = tempTrees();
afterAll(() => trees.dispose());

const fixture = async (): Promise<string> => {
  const root = trees.make('x-git-ignored-');
  await Bun.write(join(root, '.gitignore'), 'tmp/\n*.local.test.ts\n');
  await Bun.write(join(root, 'src/a.test.ts'), '');
  await Bun.write(join(root, 'tmp/copy/src/a.test.ts'), '');
  await Bun.write(join(root, 'src/b.local.test.ts'), '');
  await Bun.write(join(root, 'tmp/kept.test.ts'), '');
  return root;
};

afterEach(() => {
  resetTestDiscovery();
});

describe('unit · withoutGitIgnored', () => {
  test('drops what git check-ignore reports, keeps a tracked file whatever the pattern', async () => {
    const root = await fixture();
    git(root, 'init', '-q');
    // Tracked on purpose, under an ignored directory: git does not call it ignored, nor does this.
    git(root, 'add', '-f', 'tmp/kept.test.ts');
    const paths = [
      'src/a.test.ts',
      'tmp/copy/src/a.test.ts',
      'src/b.local.test.ts',
      'tmp/kept.test.ts',
    ];
    expect(await withoutGitIgnored(root, paths)).toEqual(['src/a.test.ts', 'tmp/kept.test.ts']);
  });

  test('outside a git work tree nothing is dropped', async () => {
    const root = await fixture();
    const paths = ['src/a.test.ts', 'tmp/copy/src/a.test.ts'];
    expect(await withoutGitIgnored(root, paths)).toEqual(paths);
  });

  test('an app root that an enclosing repository ignores keeps every file', async () => {
    // A scaffolded app under a parent checkout's ignored directory: git calls ALL of it ignored,
    // which says nothing about which of its files are the app's suite.
    const outer = trees.make('x-git-outer-');
    git(outer, 'init', '-q');
    await Bun.write(join(outer, '.gitignore'), 'apps-scratch/\n');
    const root = join(outer, 'apps-scratch', 'app');
    await Bun.write(join(root, 'package.json'), '{}');
    await Bun.write(join(root, 'src/a.test.ts'), '');
    expect(await withoutGitIgnored(root, ['src/a.test.ts'])).toEqual(['src/a.test.ts']);
  });

  test('an ignored package.json is no proxy for the root: tmp/ is still dropped', async () => {
    // `/package.json` ignored at the repo root: the manifest is ignored, the app root is not.
    const root = await fixture();
    await Bun.write(join(root, '.gitignore'), '/package.json\ntmp/\n');
    await Bun.write(join(root, 'package.json'), '{}');
    git(root, 'init', '-q');
    expect(await withoutGitIgnored(root, ['src/a.test.ts', 'tmp/copy/src/a.test.ts'])).toEqual([
      'src/a.test.ts',
    ]);
  });

  test('x test discovers no git-ignored test file either: one discovery for both', async () => {
    const root = await fixture();
    git(root, 'init', '-q');
    const found = (await discoverTests(root)).map((file) => file.path).sort();
    expect(found).toEqual(['src/a.test.ts']);
  });

  test('the unit step discovers no git-ignored test file', async () => {
    const root = await fixture();
    git(root, 'init', '-q');
    const found = (await suiteFiles(root, 'unit')).map((file) => file.path).sort();
    expect(found).toEqual(['src/a.test.ts']);
  });
});
