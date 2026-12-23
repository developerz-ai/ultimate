// What release-tag.yml's `cut` job tells GitHub, RUN and not grepped: which Release is marked
// latest, and that a new major asks for the previous one's maintenance lane. `gh` is a stub on PATH
// that prints its arguments, so the step's own shell decides.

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

    test('latest is what the branch says: main and nothing else', () => {
      expect(release.env?.['LATEST']).toContain("workflow_run.head_branch == 'main' }}");
    });

    test('a release from main is marked latest', () => {
      const { code, out } = run(release, { VERSION: '33.2.0', LATEST: 'true' });
      expect(out).toContain('<v33.2.0>');
      expect(out).toContain('<--latest=true>');
      expect(code).toBe(0);
    });

    test('a patch of an older line is not, and neither is the command a failure prints', () => {
      const { code, out } = run(release, { VERSION: '32.2.2', LATEST: 'false', GH_EXIT: '1' });
      expect(out).toContain('<--latest=false>');
      expect(out).toContain('--title v32.2.2 --latest=false --notes-file notes.md');
      expect(code).toBe(1);
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'unit · release-tag.yml, the lane it asks for',
  () => {
    const ask = step("ask for the superseded major's maintenance lane");

    test('only the first release of a major asks', () => {
      expect(ask.if).toBe(
        "steps.tag.outputs.created == 'true' && endsWith(needs.prepare.outputs.version, '.0.0')",
      );
    });

    test('the issue names the previous major and the command that cuts its lane', () => {
      const { code, out } = run(ask, { VERSION: '34.0.0', ...ask.env });
      expect(out).toContain('<Maintenance lane: 33.x>');
      expect(out).toContain('scripts/release-maint.ts --json --major 33');
      expect(code).toBe(0);
    });

    test('an issue GitHub refuses leaves the release green and says what to run', () => {
      const { code, out } = run(ask, { VERSION: '34.0.0', ...ask.env, GH_EXIT: '1' });
      expect(out).toContain('::warning::no lane issue was filed for 33.x');
      expect(code).toBe(0);
    });
  },
);
