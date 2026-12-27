// A local action is where the workflow says it is: `uses: ./ci/base` names a folder of the
// repository, and `.github/actions` is only where most of them are kept.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { appIn, askedOf, GATE, workflow } from './doctor-ci-checkout-fixture';

let tree: TempTree;
beforeEach(async () => {
  tree = tempTree('x-doctor-ci-action-');
  await Bun.write(join(tree.path, 'repo/.git/HEAD'), 'ref: refs/heads/main\n');
  await appIn(join(tree.path, 'repo'));
});
afterEach(() => tree.dispose());

const composite = (run: string): string =>
  `runs:\n  using: composite\n  steps:\n    - { run: ${run}, shell: bash }\n`;
/** How many jobs are named, where the action at `path` runs `run` and the workflow calls `uses`. */
const named = async (path: string, run: string, uses: string): Promise<number> => {
  await Bun.write(join(tree.path, 'repo', path), composite(run));
  const steps = ['- uses: actions/checkout@v5', `- uses: ${uses}`, GATE];
  return (await askedOf(join(tree.path, 'repo'), workflow(steps))).length;
};

describe('x doctor · a local action, by the folder its step names', () => {
  test.each([
    ['outside .github', 'ci/base/action.yml', './ci/base'],
    ['with a slash behind it', 'ci/base/action.yaml', './ci/base/'],
    ['at the root of the repository', 'action.yml', './'],
    ['in a folder that begins with two dots', '..ci/base/action.yml', './..ci/base'],
    ['below .github', '.github/actions/deep/base/action.yml', './.github/actions/deep/base'],
  ])('%s: its fetch counts', async (_where, path, uses) => {
    expect(await named(path, 'git fetch origin main', uses)).toBe(0);
    expect(await named(path, 'bun install', uses)).toBe(1);
  });

  test('of two files the runner takes action.yml', async () => {
    await Bun.write(join(tree.path, 'repo/ci/action.yaml'), composite('git fetch origin main'));
    expect(await named('ci/action.yml', 'bun install', './ci')).toBe(1);
  });

  test('one that is not in the repository is not read', async () => {
    expect(await named('../beside/action.yml', 'git fetch origin main', './../beside')).toBe(1);
  });
});
