// What a push to the default branch is compared with: the commit it started from, which GitHub
// writes into the event file, so a break in any commit of the push is seen. Real clones; a break
// turns the step red, and what could not be read is a finding that does not.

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
import { publishedBaseline } from './verify-contract-base';
import { contractDiffOutcome } from './verify-contract-diff';

// Each case spawns a dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

const route = (url: string): RouteFact => ({
  url,
  render: 'ssr',
  offline: 'network-only',
  hydrate: 'never',
  revalidateTags: [],
  surface: 'site',
});
const published = buildManifest({
  app: { name: 'fixture', version: '1.0.0' },
  routes: [route('/posts'), route('/about')],
});
/** `/about` is gone and no major says so. */
const broken = buildManifest({
  app: { name: 'fixture', version: '1.0.0' },
  routes: [route('/posts')],
});
const manifestless = buildManifest({ app: { name: 'fixture', version: '1.0.0' }, routes: [] });
const DAMAGED = '<<<<<<< ours\n';
const SEEN = expect.objectContaining({
  code: 'X_MANIFEST_BREAKING',
  cause: expect.stringMatching(/^1 breaking change\(s\) .*\/about/),
});

let tree: TempTree;
let origin: string;
beforeEach(async () => {
  tree = tempTree('x-contract-base-');
  origin = join(tree.path, 'origin');
  await git(tree.path, 'init', '-q', '-b', 'main', origin);
});
afterEach(() => tree.dispose());

/** One commit on `main`, by its full id. */
const commit = async (
  manifest: Manifest | string | undefined,
  message: string,
): Promise<string> => {
  if (typeof manifest === 'string') await Bun.write(join(origin, MANIFEST_FILENAME), manifest);
  else if (manifest !== undefined) await writeAppManifest(origin, manifest);
  await Bun.write(join(origin, 'message.txt'), message);
  await git(origin, 'add', '-A');
  await git(origin, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  return (await git(origin, 'rev-parse', 'HEAD')).trim();
};

/** The clone a workflow holds: the whole history, or the last `depth` commits of it. */
const clone = async (depth?: number): Promise<string> => {
  const dir = join(tree.path, `clone-${String(depth ?? 'whole')}`);
  const cut = depth === undefined ? [] : [`--depth=${String(depth)}`];
  await git(tree.path, 'clone', '-q', ...cut, `file://${origin}`, dir);
  return dir;
};

/** A push build's environment, with the event file GitHub leaves on the runner. */
const pushEnv = async (before: string, event = 'push', ref = 'refs/heads/main') => {
  const path = join(tree.path, 'event.json');
  await Bun.write(path, JSON.stringify({ ref, before, commits: [{}, {}] }));
  return { CI: 'true', GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path };
};

/** Two commits in one push: the first breaks the contract, the second touches nothing of it. */
const brokenEarlier = async (): Promise<string> => {
  const before = await commit(published, 'published');
  await commit(broken, 'the break');
  await commit(broken, 'a readme');
  return before;
};

describe('contract-diff · a push of several commits', () => {
  test('a break in an earlier commit of the push is seen, against the commit it started from', async () => {
    const before = await brokenEarlier();
    const dir = await clone();
    // What `HEAD^1` alone answers, and did: the break is on both sides of it.
    const alone = await contractDiffOutcome(dir, exec, broken, { CI: 'true' });
    expect([alone.ok, alone.findings]).toEqual([true, []]);
    const outcome = await contractDiffOutcome(dir, exec, broken, await pushEnv(before));
    expect([outcome.ok, outcome.findings]).toEqual([false, [SEEN]]);
    expect(outcome.output).toBe(
      `baseline: ${MANIFEST_FILENAME} at ${before.slice(0, 12)}, the commit this push started from`,
    );
  });

  test('a push that made the branch started from nothing: the commit before HEAD, and it says so', async () => {
    await commit(published, 'published');
    await commit(broken, 'the break');
    const dir = await clone();
    const outcome = await contractDiffOutcome(dir, exec, broken, await pushEnv('0'.repeat(40)));
    expect([outcome.ok, outcome.findings]).toEqual([false, [SEEN]]);
    expect(outcome.output).toContain('the commit before HEAD');
    expect(outcome.output).toContain('this push created the branch');
  });

  test('a start the checkout does not reach is told, and its fix makes the break seen', async () => {
    const before = await brokenEarlier();
    const dir = await clone(2);
    const env = await pushEnv(before);
    const outcome = await contractDiffOutcome(dir, exec, broken, env);
    expect([outcome.ok, outcome.warnings]).toEqual([true, undefined]);
    expect(outcome.findings.map(({ code, at }) => [code, at])).toEqual([
      ['X_MANIFEST_BREAKING', MANIFEST_FILENAME],
    ]);
    const [finding] = outcome.findings;
    expect(finding?.cause).toStartWith('not judged as a whole: ');
    expect(finding?.cause).toContain(before.slice(0, 12));
    expect(finding?.cause).toEndWith('so only its last commit was compared');
    // One commit by its name, however long the push; and what a workflow says to have it each time.
    expect(finding?.fix).toStartWith(`git fetch --no-tags origin ${before} `);
    expect(finding?.fix).toContain('fetch-depth: 0');
    const ran = await exec(['sh', '-c', finding?.fix ?? ''], { cwd: dir, env: TEMP_TREE_GIT_ENV });
    expect(ran.ok).toBe(true);
    const after = await contractDiffOutcome(dir, exec, broken, env);
    expect([after.ok, after.findings]).toEqual([false, [SEEN]]);
  });

  test.each([
    ['the whole history', undefined],
    ['two commits', 2],
    ['one commit', 1],
  ])(
    'a start a force push took off the branch is told, and its fix brings that commit: %s',
    async (_held, depth) => {
      await commit(manifestless, 'the first');
      const before = await commit(published, 'published');
      // The page is gone two commits before the new tip: `HEAD^1` has no more of it than HEAD.
      await git(origin, 'reset', '-q', '--hard', 'HEAD^1');
      await commit(broken, 'the break');
      await commit(broken, 'a readme');
      const dir = await clone(depth);
      const env = await pushEnv(before);
      const outcome = await contractDiffOutcome(dir, exec, broken, env);
      expect([outcome.ok, outcome.warnings]).toEqual([true, undefined]);
      const [finding, ...more] = outcome.findings;
      expect(more).toEqual([]);
      const some = depth === 1 ? 'not judged, nothing was compared: ' : 'not judged as a whole: ';
      expect(finding?.cause).toStartWith(some);
      expect(finding?.cause).toContain(`${before.slice(0, 12)}, which is not in this checkout`);
      expect(outcome.output).toContain(`${before.slice(0, 12)}, which is not in this checkout`);
      // No depth reaches a commit that is on no branch.
      expect(finding?.fix).not.toContain('--deepen');
      const ran = await exec(['sh', '-c', finding?.fix ?? ''], {
        cwd: dir,
        env: TEMP_TREE_GIT_ENV,
      });
      expect([ran.ok, ran.ok ? '' : ran.stderr]).toEqual([true, '']);
      const after = await contractDiffOutcome(dir, exec, broken, env);
      expect([after.ok, after.findings]).toEqual([false, [SEEN]]);
    },
  );

  test.each([
    ['no manifest', undefined],
    ['a damaged one', DAMAGED],
  ])(
    'a start that is not here, and %s before HEAD: nothing was compared, and it says that',
    async (_what, held) => {
      const before = await commit(published, 'published');
      if (held === undefined) await git(origin, 'rm', '-q', MANIFEST_FILENAME);
      await commit(held, 'the manifest is gone');
      await commit(broken, 'the break');
      const dir = await clone(2);
      const env = await pushEnv(before);
      const outcome = await contractDiffOutcome(dir, exec, broken, env);
      const [finding, ...more] = outcome.findings;
      expect([outcome.ok, more, outcome.warnings]).toEqual([true, [], undefined]);
      const why = `this push started from ${before.slice(0, 12)}, which is not in this checkout, and no ${MANIFEST_FILENAME} can be read right before HEAD`;
      expect(finding?.cause).toBe(`not judged, nothing was compared: ${why}`);
      expect(outcome.output).toBe(why);
      const ran = await exec(['sh', '-c', finding?.fix ?? ''], {
        cwd: dir,
        env: TEMP_TREE_GIT_ENV,
      });
      expect([ran.ok, ran.ok ? '' : ran.stderr]).toEqual([true, '']);
      const after = await contractDiffOutcome(dir, exec, broken, env);
      expect([after.ok, after.findings]).toEqual([false, [SEEN]]);
    },
  );

  test('one commit deep, the finding of a checkout with nothing to compare is the only one', async () => {
    const dir = await clone(await brokenEarlier().then(() => 1));
    const outcome = await contractDiffOutcome(dir, exec, broken, await pushEnv('b'.repeat(40)));
    expect(outcome.findings.map((one) => one.cause)).toEqual([
      expect.stringMatching(/^not judged, nothing was compared: this push started from b{12}, /),
    ]);
    // Where nothing names the start, or there was none, the depth is what is missing.
    for (const env of [{ CI: 'true' }, await pushEnv('0'.repeat(40))]) {
      const { findings } = await contractDiffOutcome(dir, exec, broken, env);
      expect(findings.map((one) => one.cause)).toEqual([
        expect.stringMatching(/^not judged, nothing was compared: this checkout holds one commit/),
      ]);
    }
  });

  test.each([
    ['no event file', { CI: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: '/nowhere' }],
    ['no event', { CI: 'true' }],
  ])('%s: the commit before HEAD, as before', async (_name, env) => {
    await brokenEarlier();
    const { notice, unread } = await publishedBaseline(await clone(), exec, env);
    expect(notice).toBe(
      `baseline: ${MANIFEST_FILENAME} at the commit before HEAD, the last one pushed`,
    );
    expect(unread).toBeUndefined();
  });

  test('the `before` of another event is not where a push started', async () => {
    const env = await pushEnv(await brokenEarlier(), 'workflow_dispatch');
    const { notice } = await publishedBaseline(await clone(), exec, env);
    expect(notice).toContain('the commit before HEAD');
  });

  // A tag that was moved carries where it stood: the last release, not the commit before this one.
  test('a pushed tag is compared with the commit before it, never with where the tag stood', async () => {
    const tagged = await commit(published, 'released');
    await commit(broken, 'the break, judged by its own build');
    await commit(broken, 'a readme');
    const dir = await clone();
    for (const before of [tagged, '0'.repeat(40)]) {
      const env = await pushEnv(before, 'push', 'refs/tags/latest');
      const outcome = await contractDiffOutcome(dir, exec, broken, env);
      expect([outcome.findings, outcome.warnings]).toEqual([[], undefined]);
      expect(outcome.output).toEndWith('at the commit before HEAD, the last one pushed');
    }
    // The control: a push to a branch does say where it started.
    const push = await contractDiffOutcome(dir, exec, broken, await pushEnv(tagged));
    expect([push.ok, push.findings]).toEqual([false, [SEEN]]);
  });

  // The build waited, or was run again, and the branch was moved under it: where HEAD left what is
  // there now is not where the push started, and nothing of `/about` is on either side of it.
  test.each(['back to a commit before it', 'to a history of its own'])(
    'a default branch a force push has moved since, %s: the push is still judged by its own start',
    async (where) => {
      const first = await commit(manifestless, 'nothing yet');
      const before = await commit(published, 'published');
      await commit(broken, 'the break');
      const dir = await clone();
      if (where.startsWith('back')) await git(origin, 'reset', '-q', '--hard', first);
      else {
        await git(origin, 'checkout', '-q', '--orphan', 'other');
        await commit(manifestless, 'another beginning');
        await git(origin, 'branch', '-qM', 'other', 'main');
      }
      await git(dir, 'fetch', '-q', 'origin');
      const moved = await git(dir, 'rev-parse', 'origin/main');
      expect(moved.trim()).toBe((await git(origin, 'rev-parse', 'main')).trim());
      const env = { ...(await pushEnv(before)), GITHUB_REF: 'refs/heads/main' };
      const outcome = await contractDiffOutcome(dir, exec, broken, env);
      expect([outcome.ok, outcome.findings]).toEqual([false, [SEEN]]);
      expect(outcome.output).toContain(`at ${before.slice(0, 12)}, the commit this push started`);
      // Another branch's push, and the weekly run, are judged by what is there now.
      for (const other of [
        { ...env, GITHUB_REF: 'refs/heads/feature' },
        { ...env, GITHUB_EVENT_NAME: 'schedule' },
      ]) {
        const { notice } = await publishedBaseline(dir, exec, other);
        expect(notice).toContain('origin/main');
      }
    },
  );

  test('a branch is compared with where it left the default branch, whatever its last push held', async () => {
    await commit(published, 'published');
    await git(origin, 'checkout', '-qb', 'feature');
    const before = await commit(broken, 'the break, pushed yesterday');
    await commit(broken, 'a readme, pushed now');
    await git(origin, 'checkout', '-q', 'main');
    const dir = await clone();
    await git(dir, 'checkout', '-q', 'feature');
    const outcome = await contractDiffOutcome(dir, exec, broken, await pushEnv(before));
    expect([outcome.ok, outcome.findings]).toEqual([false, [SEEN]]);
    expect(outcome.output).toContain('the merge base with origin/main');
  });
});

describe('contract-diff · the start of a push is a baseline of its own', () => {
  const [ALONE, WHOLE] = ['only this push was compared', 'the commit this push started from'];
  /** The event as GitHub writes it: with the name of the default branch. */
  const eventOf = async (before: string, ref: string) => {
    const env = await pushEnv(before, 'push', `refs/heads/${ref}`);
    const repository = { default_branch: 'main' };
    await Bun.write(
      env.GITHUB_EVENT_PATH,
      JSON.stringify({ ref: `refs/heads/${ref}`, before, repository }),
    );
    return env;
  };

  test.each([
    ['none', undefined],
    ['a damaged one', DAMAGED],
  ])('where HEAD commits no manifest: %s', async (_what, held) => {
    const before = await commit(published, 'published');
    if (held === undefined) await git(origin, 'rm', '-q', MANIFEST_FILENAME);
    await commit(held, 'the manifest is gone');
    const dir = await clone();
    const outcome = await contractDiffOutcome(dir, exec, broken, await pushEnv(before));
    expect([outcome.ok, outcome.findings]).toEqual([false, [SEEN]]);
    expect(outcome.output).toContain(
      `${MANIFEST_FILENAME} ${held === undefined ? 'is not committed' : ''}`.trim(),
    );
    expect(outcome.output).toEndWith(WHOLE);
    // And one that is not here is told, with the fetch that brings it.
    const shallow = await clone(1);
    const { findings } = await contractDiffOutcome(shallow, exec, broken, await pushEnv(before));
    expect(findings.map((one) => one.cause)).toEqual([
      expect.stringMatching(/^not judged, nothing was compared: this push started from/),
    ]);
    const quiet = await contractDiffOutcome(shallow, exec, broken, { CI: 'true' });
    expect(quiet.findings).toEqual([]);
  });

  test('where nothing in the checkout names the default branch, and the event does', async () => {
    const before = await brokenEarlier();
    const dir = await clone();
    await git(dir, 'remote', 'set-head', 'origin', '--delete');
    await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    await git(dir, 'branch', '-qm', 'main', 'here');
    const outcome = await contractDiffOutcome(dir, exec, broken, await eventOf(before, 'main'));
    expect([outcome.ok, outcome.findings]).toEqual([false, [SEEN]]);
    expect(outcome.output).toEndWith(WHOLE);
    // A branch beside it may have broken more in a push before this one: compared, and told.
    const branch = await contractDiffOutcome(dir, exec, broken, await eventOf(before, 'feature'));
    expect(branch.findings).toEqual([
      SEEN,
      expect.objectContaining({
        cause: expect.stringMatching(
          new RegExp(`^not judged as a whole: origin/main is not in this checkout, so ${ALONE}`),
        ),
      }),
    ]);
  });
});

describe('contract-diff · a manifest at the base of a push that cannot be read', () => {
  test('is a finding on a green step, with the command that shows the file', async () => {
    const before = await commit(DAMAGED, 'damaged');
    await commit(broken, 'repaired');
    const dir = await clone();
    const outcome = await contractDiffOutcome(dir, exec, broken, await pushEnv(before));
    expect([outcome.ok, outcome.warnings]).toEqual([true, undefined]);
    const [finding, ...more] = outcome.findings;
    expect(more).toEqual([]);
    expect(finding?.cause).toBe(
      `not judged, nothing was compared: ${MANIFEST_FILENAME} at ${before} is not a manifest: no baseline`,
    );
    const shown = await exec(['sh', '-c', finding?.fix ?? ''], { cwd: dir });
    expect(shown.stdout).toBe(DAMAGED);
  });

  test('the last commit is still compared where its own base can be read', async () => {
    const before = await commit(DAMAGED, 'damaged');
    await commit(published, 'repaired');
    await commit(broken, 'the break');
    const outcome = await contractDiffOutcome(await clone(), exec, broken, await pushEnv(before));
    expect(outcome.findings).toEqual([
      SEEN,
      expect.objectContaining({
        cause: expect.stringMatching(/^not judged as a whole: .* is not a manifest/),
      }),
    ]);
  });

  test('without an event file, and at the merge base of a branch', async () => {
    await commit(DAMAGED, 'damaged');
    await commit(broken, 'repaired');
    const dir = await clone();
    const pushed = await contractDiffOutcome(dir, exec, broken, { CI: 'true' });
    expect(pushed.findings[0]?.cause).toContain('is not a manifest');
    await git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD^1');
    const branch = await contractDiffOutcome(dir, exec, broken, { CI: 'true' });
    expect(branch.findings[0]?.cause).toContain('is not a manifest');
    const laptop = await contractDiffOutcome(dir, exec, broken);
    expect(laptop.findings).toEqual([]);
    expect(laptop.output).toEndWith(' is not a manifest: no baseline');
  });

  test('a base with no manifest at all published nothing', async () => {
    await Bun.write(join(origin, 'README.md'), 'x\n');
    await git(origin, 'add', '-A');
    await git(origin, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'readme');
    const before = (await git(origin, 'rev-parse', 'HEAD')).trim();
    await commit(broken, 'the first manifest');
    const outcome = await contractDiffOutcome(await clone(), exec, broken, await pushEnv(before));
    expect([outcome.findings, outcome.warnings]).toEqual([[], undefined]);
    // A baseline was looked for there and none was found: the output says both.
    expect(outcome.output).toEndWith(`not committed at ${before}: nothing published to break`);
  });
});
