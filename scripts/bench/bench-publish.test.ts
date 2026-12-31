// `.github/workflows/bench.yml`'s publishing step, RUN: its real script in a repository of the test's,
// with a `gh` and a `git push` that only write down what they were asked. What it takes over is a file
// npm's packages could have written, so only the named ones may reach the checkout and the commit.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod, symlink } from 'node:fs/promises'; // why: Bun has no chmod and no symlink.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '../../packages/testing/src/temp-tree';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from '../lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

interface Step {
  readonly run?: string;
}
const workflow = Bun.YAML.parse(
  await Bun.file(`${repoRoot()}/.github/workflows/bench.yml`).text(),
) as {
  readonly env: Readonly<Record<string, string>>;
  readonly jobs: Readonly<Record<string, { readonly steps: readonly Step[] }>>;
};
const script =
  workflow.jobs['publish']?.steps.find((step) => step.run?.includes('gh pr create'))?.run ?? '';
const published = workflow.env['PUBLISHED'] ?? '';
const files = published.trim().split('\n');
const git = Bun.which('git') ?? 'git';

/** The step over an artifact: `plant` adds to it, `open` is the number of an open pull request. */
async function publish(over: {
  readonly figures?: string;
  readonly plant?: (artifact: string) => Promise<unknown>;
  readonly pages?: string;
  readonly open?: string;
}) {
  const dir = await trees.make('bench-publish-');
  const [repo, artifact] = [join(dir, 'repo'), join(dir, 'temp/bench-results')];
  const { figures = 'new', plant, pages = 'success', open = '' } = over;
  for (const file of files) await Bun.write(join(repo, file), 'old\n');
  await Bun.write(join(repo, 'README.md'), 'old\n');
  await Bun.write(join(repo, 'hook'), '');
  const env = {
    PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    ASKED: join(dir, 'asked'),
    REAL_GIT: git,
    OPEN: open,
    RUNNER_TEMP: join(dir, 'temp'),
    PUBLISHED: published,
    PAGES: pages,
    GH_TOKEN: 'token-of-the-job',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '7',
    GITHUB_SERVER_URL: 'https://github.test',
  };
  const setup = `git init -q -b main . && git add . && git -c user.name=t -c user.email=t@t commit -qm old`;
  expect(
    (await run(['bash', '-c', setup], { cwd: repo, env: { ...process.env, HOME: dir } })).ok,
  ).toBe(true);
  if (figures !== '') {
    for (const file of files) await Bun.write(join(artifact, file), `${figures}\n`);
  }
  await plant?.(artifact);
  const record = 'printf "%s\\n" "$*" >> "$ASKED"';
  await Bun.write(
    join(dir, 'bin/git'),
    `#!/usr/bin/env bash\nif [ "$1" = push ]; then ${record}; exit 0; fi\nexec "$REAL_GIT" "$@"\n`,
  );
  await Bun.write(
    join(dir, 'bin/gh'),
    `#!/usr/bin/env bash\n${record}\nif [ "$1 $2" = 'pr list' ]; then printf '%s' "$OPEN"; fi\n`,
  );
  for (const name of ['git', 'gh']) await chmod(join(dir, 'bin', name), 0o755);
  await Bun.write(join(dir, 'step.sh'), script);
  const step = await run(['bash', '-e', '-o', 'pipefail', join(dir, 'step.sh')], {
    cwd: repo,
    env,
  });
  const asked = Bun.file(join(dir, 'asked'));
  const changed = await run([git, 'diff', '--name-only', 'main', 'HEAD'], { cwd: repo });
  const status = await run([git, 'status', '--porcelain'], { cwd: repo });
  return {
    ok: step.ok,
    output: step.output,
    asked: (await asked.exists()) ? await asked.text() : '',
    committed: changed.output.split('\n').filter((line) => line !== ''),
    left: status.output,
    repo,
  };
}

// The step runs on ubuntu alone, and a Windows checkout has no bash of its own to run it.
describe.skipIf(process.platform === 'win32')('unit · bench.yml · publish', () => {
  test('the named files, one commit, and a pull request that says a green verify is enough', async () => {
    const answer = await publish({});

    expect(answer.output).not.toContain('::error');
    expect(answer.ok).toBe(true);
    expect([...answer.committed].sort()).toEqual([...files].sort());
    expect(answer.left).toBe('');
    expect(answer.asked).toContain('workflow run ci.yml --ref bench/re-measured');
    expect(answer.asked).toContain('pr create --head bench/re-measured');
    expect(answer.asked).toContain('https://github.test/o/r/actions/runs/7');
    expect(answer.asked).toContain('A green `verify` is all it needs.');
  });

  test('one already open is rewritten, never doubled', async () => {
    const { asked } = await publish({ open: '12' });
    expect(asked).toContain('pr edit 12 --body');
    expect(asked).not.toContain('pr create');
  });

  test('a page that could not be written is published with the rest, and the text says so', async () => {
    const { committed, asked } = await publish({ pages: 'failure' });
    expect(committed).toHaveLength(files.length);
    expect(asked).toContain('**One page could not be updated**');
    expect(asked).not.toContain('is all it needs');
  });

  test('git configuration, a hook and any other file in the artifact stay where they were unpacked', async () => {
    const answer = await publish({
      plant: async (artifact) => {
        const fsmonitor = '[core]\n\tfsmonitor = touch pwned; false\n\thooksPath = hooks\n';
        await Bun.write(join(artifact, '.git/config'), fsmonitor);
        await Bun.write(join(artifact, '.git/hooks/pre-commit'), '#!/bin/sh\ntouch pwned\n');
        await chmod(join(artifact, '.git/hooks/pre-commit'), 0o755);
        await Bun.write(join(artifact, 'README.md'), 'planted\n');
        await Bun.write(join(artifact, '.github/workflows/ci.yml'), 'planted\n');
      },
    });

    expect(answer.ok).toBe(true);
    expect([...answer.committed].sort()).toEqual([...files].sort());
    expect(await Bun.file(join(answer.repo, 'pwned')).exists()).toBe(false);
    expect(await Bun.file(join(answer.repo, 'README.md')).text()).toBe('old\n');
    expect(await Bun.file(join(answer.repo, '.git/config')).text()).not.toContain('fsmonitor');
  });

  test.each([
    ['a named file', 'wiki/Compared.md', '/proc/self/environ'],
    ['a folder of one', 'linked', '..'],
  ])(
    'a link in it (%s) publishes nothing: it is read with this job’s token',
    async (_why, at, to) => {
      const answer = await publish({
        plant: async (artifact) => {
          await run(['rm', '-f', join(artifact, at)], { cwd: artifact });
          await symlink(to, join(artifact, at));
        },
      });

      expect(answer.ok).toBe(false);
      expect(answer.output).toContain(
        '::error::the bench artifact holds something other than plain',
      );
      expect(answer.asked).toBe('');
      expect(answer.committed).toEqual([]);
    },
  );

  test('nothing moved, or a file that is not there: no branch and no pull request', async () => {
    expect(await publish({ figures: 'old' })).toMatchObject({ ok: true, asked: '' });
    expect(await publish({ figures: '' })).toMatchObject({ ok: false, asked: '' });
  });
});
