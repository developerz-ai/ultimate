// The step `x doctor` prints for a workflow, pasted as printed and run in the clone a runner holds, of
// a push and of the merge GitHub makes of a pull request: the break is seen after it, and nothing
// else is.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { RouteFact } from '@ultimat3/manifest';
import { buildManifest } from '@ultimat3/manifest';
import type { TempTree } from '@ultimat3/testing';
import { TEMP_TREE_GIT_ENV, tempTree } from '@ultimat3/testing';
import { writeAppManifest } from './app-manifest';
import { git } from './cmd-upgrade-fixture';
import { appIn, askedOf, STEPS, scaffolded, stepOf, workflow } from './doctor-ci-checkout-fixture';
import { exec } from './exec';
import { CONTRACT_BASE_STEP } from './templates/github/ci-scope';
import { contractDiffOutcome } from './verify-contract-diff';

// Two dozen `git`s a case: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

let tree: TempTree;
beforeEach(async () => {
  tree = tempTree('x-doctor-ci-run-');
  await Bun.write(join(tree.path, '.git/HEAD'), 'ref: refs/heads/main\n');
  await appIn(tree.path);
});
afterEach(() => tree.dispose());

const route = (url: string): RouteFact => ({
  url,
  render: 'ssr',
  offline: 'network-only',
  hydrate: 'never',
  revalidateTags: [],
  surface: 'site',
});
const built = (...urls: readonly string[]) =>
  buildManifest({ app: { name: 'fixture', version: '1.0.0' }, routes: urls.map(route) });

describe.skipIf(process.platform === 'win32')(
  'x doctor · its line, run as a runner runs it',
  () => {
    /**
     * A repository, and what `actions/checkout` leaves of one commit of it at depth 1. A push is two
     * commits on `trunk` with the break in the first, and the event file GitHub leaves of it. A pull
     * request is the merge GitHub makes of a branch into `release`, which has moved on since; the
     * default branch never had the page.
     */
    const checkout = async (pull: boolean) => {
      const origin = join(tree.path, 'origin');
      await git(tree.path, 'init', '-q', '-b', 'trunk', origin);
      const commit = async (message: string, ...urls: readonly string[]): Promise<string> => {
        await writeAppManifest(origin, built(...urls));
        await Bun.write(join(origin, 'message.txt'), message);
        await git(origin, 'add', '-A');
        await git(origin, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
        return (await git(origin, 'rev-parse', 'HEAD')).trim();
      };
      const event = join(tree.path, 'event.json');
      let ref = 'refs/heads/trunk';
      let as = 'refs/remotes/origin/trunk';
      if (pull) {
        [ref, as] = ['refs/pull/1/merge', 'refs/remotes/pull/1/merge'];
        await commit('begun', '/posts');
        await git(origin, 'checkout', '-qb', 'release');
        await commit('published', '/posts', '/about');
        await git(origin, 'checkout', '-qb', 'feature');
        await commit('the break', '/posts');
        await git(origin, 'checkout', '-q', '--detach', 'release');
        await git(origin, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature');
        await git(origin, 'update-ref', ref, 'HEAD');
        await git(origin, 'checkout', '-q', 'release');
        await commit('a page this build has not', '/posts', '/about', '/later');
        await git(origin, 'checkout', '-q', 'trunk');
      } else {
        const start = await commit('published', '/posts', '/about');
        await commit('the break', '/posts');
        await commit('a readme', '/posts');
        await Bun.write(event, JSON.stringify({ ref, before: start }));
      }
      const dir = join(tree.path, 'runner');
      await git(tree.path, 'init', '-q', dir);
      await git(dir, 'remote', 'add', 'origin', `file://${origin}`);
      await git(dir, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', `+${ref}:${as}`);
      await git(dir, 'checkout', '-q', '--detach', as);
      const head = await git(dir, 'cat-file', 'commit', 'HEAD');
      expect(head.match(/^parent /gm)).toHaveLength(pull ? 2 : 1);
      const env = pull
        ? { GITHUB_BASE_REF: 'release' }
        : { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event };
      return { dir, env: { CI: 'true', ...env } };
    };

    const FOLDER = [
      '- uses: actions/checkout@v5',
      '  with: { path: runner }',
      '- working-directory: runner',
      '  run: bun run verify',
    ];
    const ELSEWHERE = 'defaults: { run: { working-directory: dist } }\n';
    const ROOT = [STEPS[0] ?? '', '- working-directory: .', '  run: bun run verify'];
    test.each([
      ['a push, line alone', workflow(), false],
      ['a checkout in a folder', workflow(FOLDER), false],
      ['steps that start in a folder no step has made yet', `${ELSEWHERE}${workflow(ROOT)}`, false],
      // This remote asks for no token. One that does: `doctor-ci-checkout-token.test.ts`.
      [
        'a push, a checkout that keeps no credential and a remote that asks for none',
        scaffolded.replace(CONTRACT_BASE_STEP, ''),
        false,
      ],
      [
        'a pull request into a branch that is not the default one',
        workflow(STEPS, 'pull_request'),
        true,
      ],
    ])('%s: the break is seen after it', async (_name, text, pull) => {
      const [step] = Bun.YAML.parse(stepOf(await askedOf(tree.path, text))) as [
        { readonly run: string; readonly 'working-directory'?: string },
      ];
      const { dir, env } = await checkout(pull);
      const before = await contractDiffOutcome(dir, exec, built('/posts'), env);
      expect(before.findings[0]?.cause).toStartWith('not judged, nothing was compared');
      // A step stands where it says, from the workspace, which is the checkout unless that has a path.
      const workspace = text.includes('path: runner') ? tree.path : dir;
      const starts = text.startsWith(ELSEWHERE) ? 'dist' : '.';
      const ran = await exec(['bash', '-eo', 'pipefail', '-c', step.run], {
        cwd: join(workspace, step['working-directory'] ?? starts),
        env: TEMP_TREE_GIT_ENV,
      });
      expect([ran.code, ran.ok ? '' : ran.stderr]).toEqual([0, '']);
      const { findings, warnings } = await contractDiffOutcome(dir, exec, built('/posts'), env);
      const told = [...findings.map((one) => one.cause), ...(warnings ?? [])];
      expect(told).toEqual([expect.stringContaining('/about')]);
      // And nothing else: a page its target gained since is no break of this build's.
      expect(told[0]).not.toContain('/later');
    });
  },
);
