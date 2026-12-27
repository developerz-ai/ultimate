// The step `x doctor` prints for a checkout with `persist-credentials: false`, pasted and run against
// a remote that answers no request without the job's token: a private repository. git's own smart
// HTTP server behind a password; `gh` is a stand-in that answers what its credential helper does.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun writes no file with a mode, and git runs its credential helper as a program.
import { chmod } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { TempTree } from '@ultimat3/testing';
import { TEMP_TREE_GIT_ENV, tempTree } from '@ultimat3/testing';
import { git } from './cmd-upgrade-fixture';
import { ciCheckoutWarnings } from './doctor-ci-checkout';
import { exec } from './exec';

// A dozen `git`s: seconds on a loaded runner, never bun's default five.
setDefaultTimeout(60_000);

const TOKEN = 'job-token';
const ADMITTED = `Basic ${btoa(`x-access-token:${TOKEN}`)}`;
const GH = `#!/bin/sh
[ "$*" = 'auth git-credential get' ] && [ -n "$GH_TOKEN" ] || exit 1
printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"
`;
/** A helper the repository has already. It knows nothing of this remote. */
const OWN = '!true';
const WORKFLOW = `on: push
jobs:
  gate:
    steps:
      - uses: actions/checkout@v5
        with: { persist-credentials: false }
      - run: bunx x verify
`;

/** `git http-backend` over the repositories in `root`: the CGI answer read as an HTTP one. */
const answer = async (root: string, request: Request): Promise<Response> => {
  if (request.headers.get('authorization') !== ADMITTED) {
    return new Response('', { status: 401, headers: { 'www-authenticate': 'Basic realm="git"' } });
  }
  const { pathname, search } = new URL(request.url);
  const child = Bun.spawn(['git', 'http-backend'], {
    env: {
      ...Bun.env,
      ...TEMP_TREE_GIT_ENV,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: request.method,
      PATH_INFO: pathname,
      QUERY_STRING: search.slice(1),
      CONTENT_TYPE: request.headers.get('content-type') ?? '',
      HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
      GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
    },
    stdin: await request.bytes(),
    stdout: 'pipe',
  });
  const said = Buffer.from(await new Response(child.stdout).arrayBuffer());
  const end = said.indexOf('\r\n\r\n');
  const headers = said.subarray(0, end).toString().split('\r\n');
  return new Response(said.subarray(end + 4), {
    headers: headers.map((line) => line.split(': ') as [string, string]),
  });
};

let tree: TempTree;
let server: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  tree = tempTree('x-doctor-token-');
  server = Bun.serve({ port: 0, fetch: (request) => answer(tree.path, request) });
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
    await git(dir, 'config', 'credential.helper', OWN);
    const gh = join(tree.path, 'bin/gh');
    await Bun.write(gh, GH);
    await chmod(gh, 0o755);
    const path = `${join(tree.path, 'bin')}:${Bun.env['PATH'] ?? ''}`;
    const paste = (own: Readonly<Record<string, string>>) =>
      exec(['bash', '-eo', 'pipefail', '-c', step.run], {
        cwd: dir,
        env: { ...TEMP_TREE_GIT_ENV, GH_TOKEN: undefined, PATH: path, ...own },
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
      OWN,
    );
    expect((await git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD')).trim()).toBe(
      'refs/remotes/origin/main',
    );
  });
});
