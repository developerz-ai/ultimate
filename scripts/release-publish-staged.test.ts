// The publish loop of release.yml, run as written over stand-ins for npm, bun and sleep: a package an
// earlier attempt has staged is this release's and ends its loop, however much npm prints after saying
// so. `printf "$out" | grep -q` under pipefail missed that line in a long output (2026-12-25).

import { expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun.write's `mode` sets no execute bit.
import { chmod } from 'node:fs/promises';
// why: Bun ships no path API.
import { join } from 'node:path';
import { tempTree } from '../packages/testing/src/temp-tree';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { RELEASE_WORKFLOW } from './release-workflow';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const NPM = `#!/usr/bin/env bash
[ "$1" = publish ] || exit 1
echo "published" >> "$ATTEMPTS"
echo "npm error You cannot publish over the previously staged version 9.9.9."
seq 1 200000
exit 1
`;
const WORKSPACES = `{"data":[{"publish":"public","tier":0,"name":"@ultimat3/core"}]}`;

test('a version npm has staged ends the loop at once, in an output of a megabyte', async () => {
  const workflow = Bun.YAML.parse(await Bun.file(`${repoRoot()}/${RELEASE_WORKFLOW}`).text()) as {
    readonly jobs: { readonly publish: { readonly steps: readonly { run?: string }[] } };
  };
  const loop = workflow.jobs.publish.steps.find((step) => step.run?.includes('npm publish -w'));
  await using tree = tempTree('ultimate-publish-staged-');
  for (const [name, script] of [
    ['npm', NPM],
    ['bun', `#!/usr/bin/env bash\necho '${WORKSPACES}'\n`],
    ['sleep', '#!/usr/bin/env bash\n'],
  ] as const) {
    await Bun.write(join(tree.path, name), script);
    await chmod(join(tree.path, name), 0o755);
  }
  const attempts = join(tree.path, 'attempts');
  const ran = tree.spawn(['bash', '-c', loop?.run ?? 'exit 9'], {
    env: {
      ...Bun.env,
      PATH: `${tree.path}:${Bun.env['PATH'] ?? ''}`,
      ATTEMPTS: attempts,
      VERSION: '9.9.9',
      DIST_TAG: 'latest',
    },
  });
  const said = await new Response(ran.stdout).text();
  expect(await ran.exited).toBe(0);
  expect(said).toContain('@ultimat3/core@9.9.9 is staged by an earlier attempt');
  expect(await Bun.file(attempts).text()).toBe('published\n');
});
