// `.github/actions/fetch-base` and `fetch-release-tags`, RUN: their scripts against a real origin.
// The shape test pins where they are used; this one proves what they fetch. A pull request's base is
// its merge commit's FIRST parent (#1328: main's moving tip put another PR's files in this run's
// diff), any other event's is main's tip, and a read GitHub refuses once is asked for once more.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
import { join } from 'node:path'; // why: Bun ships no path API.
import { type TempTree, tempTree } from '@ultimat3/testing';
import { repoRoot } from './lib/run';

interface Action {
  readonly runs?: { readonly steps?: readonly { readonly run?: string }[] };
}

type Name = 'fetch-base' | 'fetch-release-tags';
const pathOf = (name: Name): string => `${repoRoot()}/.github/actions/${name}`;

const script = async (name: Name): Promise<string> => {
  const action = Bun.YAML.parse(await Bun.file(`${pathOf(name)}/action.yml`).text()) as Action;
  return action.runs?.steps?.[0]?.run ?? expect.unreachable(`${name} has one run step`);
};

/** git in `cwd`, failing the test with git's own words on a non-zero exit. */
const git = async (tree: TempTree, cwd: string, args: readonly string[]): Promise<string> => {
  const done = await tree.git(args, { cwd });
  expect([args.join(' '), done.code, done.stderr]).toEqual([args.join(' '), 0, done.stderr]);
  return done.stdout.trim();
};

const commit = async (tree: TempTree, cwd: string, file: string): Promise<string> => {
  await Bun.write(join(cwd, file), file);
  await git(tree, cwd, ['add', file]);
  await git(tree, cwd, ['commit', '-q', '-m', file]);
  return git(tree, cwd, ['rev-parse', 'HEAD']);
};

/** The pull-request origin both tests read: built once, never written after. */
interface Origin {
  readonly path: string;
  readonly merge: string;
  readonly base: string;
  readonly moved: string;
}

/**
 * origin: main at `base`, a branch off it, the merge commit GitHub would build (first parent
 * `base`) on `refs/pull/1/merge`, then main moved on past `base`. Built once for the file: it is
 * ~20 serial git processes, and building it per test held each test near the 5 s default on a
 * loaded runner (#1790's CI).
 */
async function pullRequestOrigin(tree: TempTree): Promise<Origin> {
  const origin = join(tree.path, 'origin');
  await git(tree, tree.path, ['init', '-q', '-b', 'main', origin]);
  await git(tree, origin, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
  const base = await commit(tree, origin, 'base.txt');
  await git(tree, origin, ['checkout', '-q', '-b', 'topic']);
  await commit(tree, origin, 'topic.txt');
  await git(tree, origin, ['checkout', '-q', '--detach', base]);
  await git(tree, origin, ['merge', '-q', '--no-ff', '-m', 'merge', 'topic']);
  const merge = await git(tree, origin, ['rev-parse', 'HEAD']);
  await git(tree, origin, ['update-ref', 'refs/pull/1/merge', merge]);
  await git(tree, origin, ['checkout', '-q', 'main']);
  const moved = await commit(tree, origin, 'another-pr.txt');
  return { path: origin, merge, base, moved };
}

/** A depth-1 clone of the merge commit, as actions/checkout makes one for a pull_request run. */
async function pullRequestCheckout(tree: TempTree, origin: Origin, name: string): Promise<string> {
  const work = join(tree.path, name);
  await git(tree, tree.path, ['init', '-q', work]);
  await git(tree, work, ['remote', 'add', 'origin', `file://${origin.path}`]);
  await git(tree, work, ['fetch', '-q', '--depth=1', 'origin', origin.merge]);
  await git(tree, work, ['checkout', '-q', '--detach', origin.merge]);
  return work;
}

/** A `git` that refuses its first `refusals` reads of origin as GitHub does, and a `sleep` of none. */
async function refusing(tree: TempTree, refusals: number): Promise<string> {
  const bin = join(tree.path, `bin-${Bun.randomUUIDv7()}`);
  const real = Bun.which('git') ?? expect.unreachable('git is installed');
  const programs = {
    git: `case "$1" in fetch|ls-remote)
  echo "$1" >> "${bin}/reads"
  [ "$(wc -l < "${bin}/reads")" -gt ${String(refusals)} ] || { echo 'error: 403' >&2; exit 128; } ;;
esac
exec "${real}" "$@"`,
    sleep: 'exit 0',
  };
  for (const [name, body] of Object.entries(programs)) {
    await Bun.write(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  }
  return bin;
}

interface Ran {
  readonly code: number;
  readonly stderr: string;
}

async function runAction(
  tree: TempTree,
  cwd: string,
  { name = 'fetch-base', event = 'push', bin }: { name?: Name; event?: string; bin?: string },
): Promise<Ran> {
  const path = Bun.env['PATH'] ?? '';
  const child = tree.spawn(['bash', '-e', '-o', 'pipefail', '-c', await script(name)], {
    cwd,
    env: {
      ...tree.gitEnv,
      GITHUB_EVENT_NAME: event,
      GITHUB_ACTION_PATH: pathOf(name),
      PATH: bin === undefined ? path : `${bin}:${path}`,
    },
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

const worked = ({ code, stderr }: Ran): void => expect([code, stderr]).toEqual([0, stderr]);

describe('unit · fetch-base pins origin/main to the run base', () => {
  const tree = tempTree('fetch-base-');
  let origin: Origin;
  beforeAll(async () => {
    origin = await pullRequestOrigin(tree);
  });
  afterAll(async () => {
    await tree[Symbol.asyncDispose]();
  });

  test("a pull_request run reads its merge commit's first parent, not main's moved tip", async () => {
    const work = await pullRequestCheckout(tree, origin, 'work-pr');
    worked(await runAction(tree, work, { event: 'pull_request' }));
    const fetched = await git(tree, work, ['rev-parse', 'refs/remotes/origin/main']);
    expect(fetched).toBe(origin.base);
    expect(fetched).not.toBe(origin.moved);
  });

  test("any other event reads main's tip", async () => {
    const work = await pullRequestCheckout(tree, origin, 'work-push');
    worked(await runAction(tree, work, {}));
    expect(await git(tree, work, ['rev-parse', 'refs/remotes/origin/main'])).toBe(origin.moved);
  });
});

describe.skipIf(process.platform === 'win32')('unit · a read of origin GitHub refuses', () => {
  const tree = tempTree('fetch-again-');
  const origin = join(tree.path, 'origin');
  let work = '';
  beforeAll(async () => {
    await git(tree, tree.path, ['init', '-q', '-b', 'main', origin]);
    for (const tag of ['v1.9.0', 'v1.10.0', 'v1.10.1', 'v2.0.0-beta.1', 'nightly']) {
      await commit(tree, origin, tag);
      await git(tree, origin, ['tag', '-a', tag, '-m', tag]);
    }
  });
  beforeEach(async () => {
    work = join(tree.path, Bun.randomUUIDv7());
    await git(tree, tree.path, ['init', '-q', work]);
    await git(tree, work, ['remote', 'add', 'origin', `file://${origin}`]);
  });
  afterAll(() => tree.dispose());

  const tags = () => git(tree, work, ['tag', '--list']);

  test('the two newest releases come, and neither a beta nor any other tag', async () => {
    worked(await runAction(tree, work, { name: 'fetch-release-tags' }));
    expect((await tags()).split('\n').toSorted()).toEqual(['v1.10.0', 'v1.10.1']);
  });

  test.each(['fetch-base', 'fetch-release-tags'] as const)('%s asks once more', async (name) => {
    const ran = await runAction(tree, work, { name, bin: await refusing(tree, 1) });
    worked(ran);
    expect(ran.stderr).toContain('once more in 5 s');
    const refs = await git(tree, work, ['for-each-ref', '--format=%(refname)']);
    expect(refs).toContain(name === 'fetch-base' ? 'refs/remotes/origin/main' : 'v1.10.1');
  });

  // Inside the loop's own `$( )` a refused `ls-remote` was a release list with nothing in it.
  test.each(['fetch-base', 'fetch-release-tags'] as const)('%s is red after that', async (name) => {
    const { code, stderr } = await runAction(tree, work, { name, bin: await refusing(tree, 9) });
    expect(code).toBe(128);
    expect(stderr.match(/error: 403/g)).toHaveLength(2);
    expect(await tags()).toBe('');
  });

  test('an origin with no release is no refusal', async () => {
    const bare = join(tree.path, 'no-release');
    await git(tree, tree.path, ['init', '-q', '-b', 'main', bare]);
    await commit(tree, bare, 'first');
    await git(tree, work, ['remote', 'set-url', 'origin', `file://${bare}`]);
    worked(await runAction(tree, work, { name: 'fetch-release-tags' }));
    expect(await tags()).toBe('');
  });
});
