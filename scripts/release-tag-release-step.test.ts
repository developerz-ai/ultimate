// What release-tag.yml's `cut` job tells GitHub, RUN and not grepped: the Release it makes, and what
// it prints when GitHub refuses. `gh` is a stub on PATH that prints its arguments, so the step's own shell decides.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, chmod or recursive remove.
import { chmod, mkdtemp, rm } from 'node:fs/promises';
// why: Bun has no temp-directory or path-join primitive.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoRoot } from './lib/run';

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
}

const workflow = Bun.YAML.parse(
  await Bun.file(`${repoRoot()}/.github/workflows/release-tag.yml`).text(),
) as { readonly jobs: { readonly cut: { readonly steps: readonly Step[] } } };

const step = (name: string): Step =>
  workflow.jobs.cut.steps.find((one) => one.name === name) ??
  expect.unreachable(`release-tag.yml's cut job has no step named "${name}"`);

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'release-tag-release-'));
  await Bun.write(
    join(dir, 'gh'),
    '#!/usr/bin/env bash\nprintf \'<%s>\' gh "$@"\nexit "${GH_EXIT:-0}"\n',
  );
  await chmod(join(dir, 'gh'), 0o755);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const run = (one: Step, env: Readonly<Record<string, string>>) => {
  const child = Bun.spawnSync(['bash', '-c', one.run ?? 'exit 99'], {
    env: { PATH: `${dir}:${process.env['PATH'] ?? ''}`, RUNNER_TEMP: dir, NOTES: 'n', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  });
  return { code: child.exitCode, out: `${child.stdout.toString()}${child.stderr.toString()}` };
};

describe.skipIf(process.platform === 'win32')(
  'unit · release-tag.yml, the Release it makes',
  () => {
    const release = step('GitHub Release from the tag');

    test('it is marked latest, on the tag that already exists', () => {
      const { code, out } = run(release, { VERSION: '33.2.0' });
      expect(out).toContain('<v33.2.0><--verify-tag>');
      expect(out).toContain('<--latest>');
      expect(code).toBe(0);
    });

    test('a failure is red and prints the whole command that finishes the cut', () => {
      const { code, out } = run(release, { VERSION: '33.2.0', GH_EXIT: '1' });
      expect(out).toContain('--title v33.2.0 --latest --notes-file notes.md');
      expect(out).toContain('gh workflow run release.yml --ref v33.2.0 -f version=33.2.0');
      expect(code).toBe(1);
    });
  },
);
