// A private repository as a runner sees it: git's own smart HTTP server behind the job's token, a
// stand-in for `gh` that answers what its credential helper does, and a helper that was there before,
// with a credential that has been revoked since.

// why: Bun writes no file with a mode, and git runs its credential helper as a program.
import { chmod } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { TEMP_TREE_GIT_ENV, TEMP_TREE_GIT_TIMEOUT_MS } from '@ultimat3/testing';

export const TOKEN = 'job-token';
const ADMITTED = `Basic ${btoa(`x-access-token:${TOKEN}`)}`;
const GH = `#!/bin/sh
[ "$*" = 'auth git-credential get' ] && [ -n "$GH_TOKEN" ] || exit 1
printf 'username=x-access-token\\npassword=%s\\n' "$GH_TOKEN"
`;
/** A helper the repository has already. What it knows of this remote is of yesterday. */
export const STALE_HELPER = '!f() { echo username=someone; echo password=revoked; }; f';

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
    timeout: TEMP_TREE_GIT_TIMEOUT_MS,
  });
  const said = Buffer.from(await new Response(child.stdout).arrayBuffer());
  const end = said.indexOf('\r\n\r\n');
  const headers = said.subarray(0, end).toString().split('\r\n');
  return new Response(said.subarray(end + 4), {
    headers: headers.map((line) => line.split(': ') as [string, string]),
  });
};

/** Every repository in `root`, to whoever brings the token. */
export const tokenRemote = (root: string) =>
  Bun.serve({ port: 0, fetch: (request) => answer(root, request) });

/** The environment of a step that finds the stand-in as `gh`. No token: a step names its own. */
export const ghEnv = async (dir: string): Promise<Readonly<Record<string, string | undefined>>> => {
  const gh = join(dir, 'bin/gh');
  await Bun.write(gh, GH);
  await chmod(gh, 0o755);
  const path = `${join(dir, 'bin')}:${Bun.env['PATH'] ?? ''}`;
  return { ...TEMP_TREE_GIT_ENV, GH_TOKEN: undefined, PATH: path };
};
