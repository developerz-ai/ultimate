// The history `contract-diff` compares with, fetched by one step of the gate job. Executed over real
// shallow clones and read by the step's own baseline: one commit deep, a pushed branch was compared
// with itself and every breaking change was green in a scaffolded app's CI.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { TEMP_TREE_GIT_ENV, TEMP_TREE_GIT_TIMEOUT_MS, tempTree } from '@ultimat3/testing';
import { YAML } from 'bun';
import { exec } from '../../exec';
import { publishedBaseline } from '../../verify-contract-base';
import { committedAppManifest } from '../../verify-contract-diff';
import { names } from '../naming';
import { CI_WORKFLOW_PATH, githubFiles } from './ci.yml';

// Each case spawns a few dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

interface Step {
  readonly if?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
}

const step = (): Step => {
  const text = String(
    githubFiles(names('ledger-demo')).find((file) => file.path === CI_WORKFLOW_PATH)?.contents,
  );
  const doc = YAML.parse(text) as { jobs?: { gate?: { steps?: readonly Step[] } } };
  return (
    doc.jobs?.gate?.steps?.find((one) => one.if?.includes('contract-diff')) ??
    expect.unreachable('no step fetches the baseline')
  );
};

describe.skipIf(process.platform === 'win32')('unit · the baseline of a pushed commit', () => {
  const tree = tempTree('ci-contract-base-');
  afterAll(() => tree.dispose());
  let made = 0;

  const git = (cwd: string, ...args: string[]): string => {
    const run = Bun.spawnSync(['git', ...args], {
      cwd,
      env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
      timeout: TEMP_TREE_GIT_TIMEOUT_MS,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (run.exitCode !== 0) expect.unreachable(`git ${args.join(' ')}: ${run.stderr.toString()}`);
    return run.stdout.toString().trim();
  };

  /** Two commits on `trunk`, the default branch, and one of `feature`'s own since the first. */
  const origin = join(tree.path, 'origin');
  const commit = async (text: string): Promise<void> => {
    await Bun.write(join(origin, 'x.manifest.json'), text);
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'work');
  };
  const ready = (async (): Promise<void> => {
    git(tree.path, 'init', '-q', '-b', 'trunk', origin);
    await commit('{"at":"fork"}');
    git(origin, 'checkout', '-q', '-b', 'feature');
    await commit('{"at":"feature"}');
    git(origin, 'checkout', '-q', 'trunk');
    await commit('{"at":"trunk"}');
  })();

  /** A runner's checkout of `branch` — one commit deep, no `origin/HEAD` — with the step run in it. */
  const checkout = async (
    branch: string,
    depth: readonly string[] = ['--depth=1'],
    { from = origin, base = 'trunk' }: { readonly from?: string; readonly base?: string } = {},
  ) => {
    await ready;
    made += 1;
    const dir = join(tree.path, `checkout-${String(made)}`);
    git(tree.path, 'clone', '-q', ...depth, '--branch', branch, `file://${origin}`, dir);
    git(dir, 'remote', 'set-head', 'origin', '--delete');
    git(dir, 'remote', 'set-url', 'origin', `file://${from}`);
    const child = tree.track(
      Bun.spawn(['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', step().run ?? ''], {
        cwd: dir,
        env: { ...Bun.env, ...TEMP_TREE_GIT_ENV, BASE: base, GITHUB_REF_NAME: branch },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );
    const [code, said] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { dir, code, said };
  };

  test('only the part that runs contract-diff pays for it, and the base is the default branch', () => {
    expect(step().if).toBe("contains(matrix.only, 'contract-diff')");
    expect(step().env?.['BASE']).toBe(
      // A schedule's event names no repository, and an empty branch is no refspec: `ref_name` is the
      // default branch there.
      [
        '$',
        '{{ github.base_ref || github.event.repository.default_branch || github.ref_name }}',
      ].join(''),
    );
  });

  test('a branch is compared with where it left the default branch, whatever that is called', async () => {
    const { dir, code } = await checkout('feature');
    expect(code).toBe(0);
    const { notice } = await publishedBaseline(dir, exec, { CI: 'true' });
    expect(notice).toBe('baseline: x.manifest.json at the merge base with origin/trunk');
  });

  test('a push to the default branch is compared with the commit before it', async () => {
    const { dir, code } = await checkout('trunk');
    expect(code).toBe(0);
    const { notice } = await publishedBaseline(dir, exec, { CI: 'true' });
    expect(notice).toBe('baseline: x.manifest.json at the commit before HEAD, the last one pushed');
  });

  test('a pull request from a fork has its base, so nothing is left unread', async () => {
    const { dir } = await checkout('feature');
    const { notice } = await committedAppManifest(dir, exec, { GITHUB_BASE_REF: 'trunk' });
    expect(notice).toStartWith('baseline: x.manifest.json at the merge base with origin/trunk');
  });

  test('a checkout that holds the whole history already is no error', async () => {
    expect(await checkout('feature', [])).toMatchObject({ code: 0, said: '' });
  });

  test('the first push, before the default branch GitHub names exists: the pushed one is its own base', async () => {
    const { dir, code, said } = await checkout('trunk', ['--depth=1'], { base: 'main' });
    expect([code, said]).toEqual([0, '']);
    const { notice } = await publishedBaseline(dir, exec, { CI: 'true' });
    expect(notice).toBe('baseline: x.manifest.json at the commit before HEAD, the last one pushed');
  });

  test('a fetch that fails is red, with what to do: green, it compared the commit with itself', async () => {
    const from = join(tree.path, 'gone');
    const { code, said } = await checkout('feature', ['--depth=1'], { from });
    expect(code).toBe(1);
    expect(said).toMatch(/^::error::.*trunk.*Re-run this job.*install gh/);
  });
});
