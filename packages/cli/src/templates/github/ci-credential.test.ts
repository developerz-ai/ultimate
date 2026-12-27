// Every line of `x new`'s ci.yml that asks the remote brings the job's token, and that token is what the
// remote gets: git takes the first answer of its helpers, and a runner of one's own may have a helper
// with a credential that was revoked. Each step is run as written, against a remote that asks.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { git } from '../../cmd-upgrade-fixture';
import { exec } from '../../exec';
import { ghEnv, STALE_HELPER, TOKEN, tokenRemote } from '../../git-token-remote-fixture';
import { names } from '../naming';
import { CI_WORKFLOW_PATH, githubFiles } from './ci.yml';

// A dozen `git`s a case: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

const workflow = String(
  githubFiles(names('ledger-demo')).find((file) => file.path === CI_WORKFLOW_PATH)?.contents,
);
interface Step {
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
}
const { jobs } = Bun.YAML.parse(workflow) as {
  readonly jobs: Readonly<Record<string, { readonly steps?: readonly Step[] }>>;
};
const steps = Object.values(jobs).flatMap((job) => job.steps ?? []);
/** What the step names itself, with the job's token where it asks for it: `''` is a job without one. */
const envOf = ({ env = {} }: Step, token: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(env).map(([name, value]) => [
      name,
      value.replace(/\$\{\{ *github\.token *\}\}/, () => token),
    ]),
  );

let tree: TempTree;
let server: ReturnType<typeof tokenRemote>;
beforeEach(() => {
  tree = tempTree('x-ci-credential-');
  server = tokenRemote(tree.path);
});
afterEach(async () => {
  await server.stop(true);
  await tree.dispose();
});

test('unit · each line that names gh as the helper empties the list of helpers first', () => {
  const helpers = workflow.match(/-c credential\.helper='!gh auth git-credential'/g) ?? [];
  const emptied = workflow.match(
    /-c credential\.helper= -c credential\.helper='!gh auth git-credential'/g,
  );
  expect(helpers.length).toBeGreaterThanOrEqual(2);
  expect(emptied).toHaveLength(helpers.length);
});

describe.skipIf(process.platform === 'win32')(
  'live process · beside a helper that is out of date',
  () => {
    // The scope step asks GitHub first, and its fetch may fail: its line is the prose job's own.
    test.each([
      ['the history of the prose run', '--is-shallow-repository)" = true ]; then\n  git', 'main'],
      ['the base contract-diff compares with', 'authed()', 'main'],
      // The first push: only an answer of the remote says that the default branch is not there yet.
      ['the branch that is pushed, where that base is not there', 'authed()', 'trunk'],
      ['a base that is another branch than the one that is pushed', 'authed()', 'release'],
    ])('%s', async (_what, mark, base) => {
      const step =
        steps.find(({ run }) => run?.includes(mark)) ?? expect.unreachable(`no step: ${mark}`);
      const origin = join(tree.path, 'origin');
      await git(tree.path, 'init', '-q', '-b', 'main', origin);
      for (const message of ['one', 'two'])
        await git(origin, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', message);
      const tip = (await git(origin, 'rev-parse', 'HEAD')).trim();
      const released = (await git(origin, 'rev-parse', 'HEAD~1')).trim();
      await git(origin, 'branch', 'release', released);
      const dir = join(tree.path, 'runner');
      await git(tree.path, 'clone', '-q', '--depth=1', `file://${origin}`, dir);
      await git(
        dir,
        'remote',
        'set-url',
        'origin',
        `http://localhost:${String(server.port)}/origin`,
      );
      await git(dir, 'config', 'credential.helper', STALE_HELPER);
      // The clone has written it: only the step may be what the ref is there by.
      await git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
      const sha = (await git(dir, 'rev-parse', 'HEAD')).trim();
      const env = {
        ...(await ghEnv(tree.path)),
        GITHUB_REF_NAME: 'main',
        GITHUB_SHA: sha,
      };
      const ranWith = (token: string) =>
        exec(['bash', '--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run ?? ''], {
          cwd: dir,
          env: { ...env, ...envOf(step, token), BASE: base },
        });
      expect((await ranWith('')).ok).toBe(false);
      const ran = await ranWith(TOKEN);
      expect([ran.code, ran.ok ? '' : ran.stderr]).toEqual([0, '']);
      expect((await git(dir, 'rev-list', '--count', 'HEAD')).trim()).toBe('2');
      // The branch it was asked for, and not the one that happens to be pushed.
      // The prose run compares with a commit the job before it named, and asks for no branch.
      const [ref, at] = base === 'release' ? ['origin/release', released] : ['origin/main', tip];
      if (mark === 'authed()') expect((await git(dir, 'rev-parse', ref)).trim()).toBe(at);
      expect((await git(dir, 'config', '--get-all', '--local', 'credential.helper')).trim()).toBe(
        STALE_HELPER,
      );
    });
  },
);
