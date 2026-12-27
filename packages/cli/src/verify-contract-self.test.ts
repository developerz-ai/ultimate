// `contract-diff` in a CI checkout that holds nothing but the commit under test: the manifest it
// reads was committed beside the code it describes, so it is green whatever broke. Real clones, as
// `actions/checkout` leaves them; each printed fix is run as printed, and the break is seen after it.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { Manifest, RouteFact } from '@ultimat3/manifest';
import { buildManifest, MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { TempTree } from '@ultimat3/testing';
import { TEMP_TREE_GIT_ENV, tempTree } from '@ultimat3/testing';
import { writeAppManifest } from './app-manifest';
import { git } from './cmd-upgrade-fixture';
import { exec } from './exec';
import { render } from './output';
import { contractDiffOutcome } from './verify-contract-diff';

// Each case spawns a dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

const CI = { CI: 'true' };

const manifestOf = (...urls: readonly string[]): Manifest =>
  buildManifest({
    app: { name: 'fixture', version: '1.0.0' },
    routes: urls.map(
      (url): RouteFact => ({
        url,
        render: 'ssr',
        offline: 'network-only',
        hydrate: 'never',
        revalidateTags: [],
        surface: 'site',
      }),
    ),
  });
const published = manifestOf('/posts', '/about');
/** `/about` is gone and no major says so. */
const broken = manifestOf('/posts');

let tree: TempTree;
beforeEach(() => {
  tree = tempTree('x-contract-self-');
});
afterEach(() => tree.dispose());

const commit = async (dir: string, manifest: Manifest | undefined, message: string) => {
  if (manifest !== undefined) await writeAppManifest(dir, manifest);
  await Bun.write(join(dir, 'message.txt'), message);
  await git(dir, 'add', '-A');
  await git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
};

/** A repository whose default branch is `branch`, one commit per manifest. */
const origin = async (branch: string, ...manifests: readonly (Manifest | undefined)[]) => {
  const dir = join(tree.path, 'origin');
  await git(tree.path, 'init', '-q', '-b', branch, dir);
  for (const [at, manifest] of manifests.entries()) await commit(dir, manifest, `c${String(at)}`);
  return dir;
};

/** What `actions/checkout` leaves of a push to `branch`: that branch's ref, and no `origin/HEAD`. */
const checkout = async (from: string, branch: string, depth: readonly string[] = ['--depth=1']) => {
  const dir = join(tree.path, 'checkout');
  await git(tree.path, 'init', '-q', dir);
  await git(dir, 'remote', 'add', 'origin', `file://${from}`);
  const spec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  await git(dir, 'fetch', '-q', '--no-tags', ...depth, 'origin', spec);
  await git(dir, 'checkout', '-q', '-B', branch, `refs/remotes/origin/${branch}`);
  await git(dir, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD').catch(() => '');
  return dir;
};

/** The one thing the step has to say, with its fix; the step stays green (wiki/Stability.md). */
const told = async (dir: string, head = broken, env: Readonly<Record<string, string>> = CI) => {
  const outcome = await contractDiffOutcome(dir, exec, head, env);
  expect(outcome.ok).toBe(true);
  expect(outcome.findings.map(({ code, at }) => [code, at])).toEqual([
    ['X_MANIFEST_BREAKING', MANIFEST_FILENAME],
  ]);
  const [finding] = outcome.findings;
  expect(finding?.cause).toStartWith('not judged, nothing was compared: ');
  return { cause: finding?.cause ?? '', fix: finding?.fix ?? '', outcome };
};

/** The fix as printed, in the shell a workflow's `run:` gives it, and what the step says then. */
const afterFix = async (dir: string, fix: string) => {
  const ran = await exec(['bash', '-eo', 'pipefail', '-c', fix], {
    cwd: dir,
    env: TEMP_TREE_GIT_ENV,
  });
  expect([ran.code, ran.ok ? '' : ran.stderr]).toEqual([0, '']);
  const outcome = await contractDiffOutcome(dir, exec, broken, CI);
  expect([outcome.ok, outcome.warnings]).toEqual([false, undefined]);
  return outcome.findings;
};
const NO_OWN = `HEAD has no ${MANIFEST_FILENAME} that can be read`;
const SEEN = [
  expect.objectContaining({
    code: 'X_MANIFEST_BREAKING',
    cause: expect.stringMatching(/^1 breaking change\(s\) .*\/about/),
  }),
];

describe.skipIf(process.platform === 'win32')('contract-diff · one commit in CI', () => {
  test('a push to the default branch at depth 1 is told, and its fix makes the break seen', async () => {
    const dir = await checkout(await origin('main', published, broken), 'main');
    const { cause, fix } = await told(dir);
    expect(cause).toContain('one commit');
    expect(await afterFix(dir, fix)).toEqual(SEEN);
  });

  test('a default branch called something else: one fix, no name to fill in', async () => {
    const dir = await checkout(await origin('master', published, broken), 'master');
    const { cause, fix } = await told(dir);
    expect(cause).toContain('origin/main');
    expect(await afterFix(dir, fix)).toEqual(SEEN);
  });

  test('the whole history and no name for the default branch is told too', async () => {
    const dir = await checkout(await origin('master', published, broken), 'master', []);
    expect(await afterFix(dir, (await told(dir)).fix)).toEqual(SEEN);
  });

  test('a push to a branch of its own', async () => {
    const from = await origin('main', published);
    await git(from, 'checkout', '-qb', 'feature');
    await commit(from, broken, 'feature');
    await git(from, 'checkout', '-q', 'main');
    await commit(from, published, 'main moved on');
    const dir = await checkout(from, 'feature');
    expect(await afterFix(dir, (await told(dir)).fix)).toEqual(SEEN);
  });

  test.each([
    ['the ref set to HEAD', 1],
    ['a base with a commit more', 2],
  ])('a pull request whose base holds the commit under test, %s', async (_shape, commits) => {
    const from = await origin('main', published);
    await git(from, 'checkout', '-qb', 'feature');
    await commit(from, broken, 'feature');
    const dir = await checkout(from, 'feature', []);
    if (commits === 2) await commit(dir, broken, 'base');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    if (commits === 2) await git(dir, 'reset', '-q', '--hard', 'HEAD^1');
    const env = { ...CI, GITHUB_BASE_REF: 'main' };
    const { cause, fix } = await told(dir, broken, env);
    expect(cause).toContain('origin/main already holds the commit under test');
    const [command = ''] = fix.split('   #');
    await git(dir, ...command.split(' ').slice(1));
    const after = await contractDiffOutcome(dir, exec, broken, env);
    expect([after.ok, after.findings.map((one) => one.cause)]).toEqual([
      false,
      [expect.stringContaining('/about')],
    ]);
    // On a laptop nobody is told: the edit is what is measured.
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const laptop = await contractDiffOutcome(dir, exec, broken, { GITHUB_BASE_REF: 'main' });
    expect(laptop.findings).toEqual([]);
  });

  test('a pull request that commits no manifest, its base not fetched', async () => {
    const from = await origin('main', published);
    await git(from, 'checkout', '-qb', 'feature');
    await git(from, 'rm', '-q', MANIFEST_FILENAME);
    await commit(from, undefined, 'feature');
    const dir = await checkout(from, 'feature');
    // As a workflow that builds it: on disk, so the step runs, and in no commit here.
    await writeAppManifest(dir, broken);
    const env = { ...CI, GITHUB_BASE_REF: 'main' };
    const { cause, fix } = await told(dir, broken, env);
    expect(cause).toEndWith(`origin/main is not fetched, and ${NO_OWN}`);
    const ran = await exec(['sh', '-c', fix], { cwd: dir, env: TEMP_TREE_GIT_ENV });
    expect(ran.ok).toBe(true);
    const after = await contractDiffOutcome(dir, exec, broken, env);
    expect([after.ok, after.findings.map((one) => one.cause)]).toEqual([
      false,
      [expect.stringContaining('/about')],
    ]);
  });

  // Fetched, and the commit under test: nothing to fetch it for, and no word of a missing fetch.
  test.each([
    ['none', undefined],
    ['a damaged one', '<<<<<<< ours\n'],
  ])(
    'a pull request whose base is the commit under test, which commits no manifest: %s',
    async (_what, held) => {
      const from = await origin('main', undefined);
      if (held !== undefined) await Bun.write(join(from, MANIFEST_FILENAME), held);
      await commit(from, undefined, 'the head');
      const dir = await checkout(from, 'main');
      await writeAppManifest(dir, broken);
      const env = { ...CI, GITHUB_BASE_REF: 'main' };
      const { cause, outcome } = await told(dir, broken, env);
      const why = `origin/main already holds the commit under test, and ${NO_OWN}`;
      expect(cause).toEndWith(why);
      expect(outcome.output).toEndWith(why);
      await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
      expect((await told(dir, broken, env)).cause).toEndWith(
        `origin/main is not fetched, and ${NO_OWN}`,
      );
    },
  );

  test('printed, a green step says it whole and not as a count', async () => {
    const dir = await checkout(await origin('main', published, broken), 'main');
    const { outcome } = await told(dir);
    const steps = [{ name: 'contract-diff', skipped: false, durationMs: 1, ...outcome }];
    const text = render({ ok: true, command: 'verify', summary: 'all green', steps }, false);
    expect(text).toContain('nothing was compared');
    expect(text).toContain('git fetch --no-tags --deepen=100 origin $(git rev-parse HEAD) ');
  });

  test('a tree with no .git is its own contract', async () => {
    const dir = join(tree.path, 'tarball');
    await writeAppManifest(dir, broken);
    const { findings } = await contractDiffOutcome(dir, exec, broken, CI);
    expect(findings.map((one) => one.cause)).toEqual([
      `not judged as a whole: git reads no checkout here, so ${MANIFEST_FILENAME} on disk was compared, which describes the code beside it whatever that broke`,
    ]);
    // It was: a break of that file is red, and beside it nothing says that nothing was compared.
    await writeAppManifest(dir, published);
    const red = await contractDiffOutcome(dir, exec, broken, CI);
    expect([red.ok, red.findings.length]).toEqual([false, 2]);
    expect(red.findings.map((one) => one.cause).join('\n')).not.toContain('nothing was compared');
    await writeAppManifest(dir, broken);
    const laptop = await contractDiffOutcome(dir, exec, broken);
    expect(laptop.findings).toEqual([]);
  });

  test('a tree with no .git, and a file in it that is no manifest', async () => {
    const dir = join(tree.path, 'tarball');
    await Bun.write(join(dir, MANIFEST_FILENAME), '<<<<<<< ours\n');
    const { cause, outcome } = await told(dir);
    expect(cause).toEndWith(
      `git reads no checkout here, and ${MANIFEST_FILENAME} on disk is no manifest that can be read`,
    );
    expect(outcome.output).toBe(
      `not a git checkout, and ${MANIFEST_FILENAME} on disk is no manifest that can be read: no baseline`,
    );
    const laptop = await contractDiffOutcome(dir, exec, broken);
    expect(laptop.findings).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('contract-diff · nothing to be told', () => {
  const quiet = async (dir: string, env: Readonly<Record<string, string>> = CI) => {
    const outcome = await contractDiffOutcome(dir, exec, broken, env);
    expect([outcome.ok, outcome.findings, outcome.warnings]).toEqual([true, [], undefined]);
  };

  test.each(['main', 'trunk'])('the first commit of a repository, on %s', async (branch) => {
    await quiet(await checkout(await origin(branch, broken), branch));
  });

  test('the first commit that carries a manifest published nothing before it', async () => {
    const from = await origin('main', undefined, broken);
    await quiet(await checkout(from, 'main', ['--depth=2']));
  });

  test('a branch that brings the first manifest, beside a default branch that has none', async () => {
    const from = await origin('main', undefined);
    await git(from, 'checkout', '-qb', 'feature');
    await commit(from, broken, 'feature');
    const dir = await checkout(from, 'feature');
    await git(dir, 'fetch', '-q', '--depth=1', 'origin', '+main:refs/remotes/origin/main');
    await quiet(dir);
  });

  test('a laptop, where HEAD is what the edit is measured against', async () => {
    await quiet(await checkout(await origin('main', published, broken), 'main'), {});
  });
});
