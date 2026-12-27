// The step `x doctor` prints for a checkout with `persist-credentials: false`, pasted and run against
// a remote that answers no request without the job's token (`git-token-remote-fixture.ts`).

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { git } from './cmd-upgrade-fixture';
import { ciCheckoutWarnings } from './doctor-ci-checkout';
import { exec } from './exec';
import { ghEnv, STALE_HELPER, TOKEN, tokenRemote } from './git-token-remote-fixture';

// A dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

const WORKFLOW = `on: push
jobs:
  gate:
    steps:
      - uses: actions/checkout@v5
        with: { persist-credentials: false }
      - run: bunx x verify
`;

let tree: TempTree;
let server: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  tree = tempTree('x-doctor-token-');
  server = tokenRemote(tree.path);
});
afterEach(async () => {
  await server.stop(true);
  await tree.dispose();
});

describe.skipIf(process.platform === 'win32')('x doctor · the step that brings a token', () => {
  test('fetches from a remote that refuses the same step without it', async () => {
    const app = join(tree.path, 'app');
    await Bun.write(join(app, '.git/HEAD'), 'ref: refs/heads/main\n');
    await Bun.write(join(app, MANIFEST_FILENAME), '{}\n');
    await Bun.write(join(app, '.github/workflows/ci.yml'), WORKFLOW);
    const [warning] = await ciCheckoutWarnings(app);
    const [step] = Bun.YAML.parse(warning?.fix ?? '') as [
      { readonly run: string; readonly env: Readonly<Record<string, string>> },
    ];
    // The one expression in it, as a runner fills it in.
    const env = Object.fromEntries(
      Object.entries(step.env).map(([name, value]) => [
        name,
        value.replace(/\$\{\{ github\.token \}\}/, TOKEN),
      ]),
    );

    const origin = join(tree.path, 'origin');
    await git(tree.path, 'init', '-q', '-b', 'main', origin);
    for (const message of ['one', 'two']) {
      await git(origin, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', message);
    }
    // As the checkout leaves it: one commit, its remote by the name a runner knows, no credential.
    const dir = join(tree.path, 'runner');
    await git(tree.path, 'clone', '-q', '--depth=1', `file://${origin}`, dir);
    await git(dir, 'remote', 'set-url', 'origin', `http://localhost:${String(server.port)}/origin`);
    await git(dir, 'remote', 'set-head', 'origin', '--delete');
    await git(dir, 'config', 'credential.helper', STALE_HELPER);
    const bare = await ghEnv(tree.path);
    const paste = (own: Readonly<Record<string, string>>) =>
      exec(['bash', '-eo', 'pipefail', '-c', step.run], {
        cwd: dir,
        env: { ...bare, ...own },
      });
    const commits = async (): Promise<string> =>
      (await git(dir, 'rev-list', '--count', 'HEAD')).trim();

    expect((await paste({})).ok).toBe(false);
    expect(await commits()).toBe('1');
    const ran = await paste(env);
    expect([ran.code, ran.ok ? '' : ran.stderr]).toEqual([0, '']);
    expect(await commits()).toBe('2');
    // The step's word alone: the steps behind it keep the credentials the repository was given.
    expect((await git(dir, 'config', '--get-all', '--local', 'credential.helper')).trim()).toBe(
      STALE_HELPER,
    );
    expect((await git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD')).trim()).toBe(
      'refs/remotes/origin/main',
    );
  });
});
