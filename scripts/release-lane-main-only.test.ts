// Only the latest major is released, and only from main: release.yml's two questions about a tag,
// RUN with the step's own shell and not grepped. `gh` and the registry are stubs; the dist-tag is
// decided by the real scripts/dist-tag.ts, read through the real jq. A `v*` tag can name any commit,
// so what release-tag.yml's trigger refuses to cut, these refuse to publish.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no mkdtemp, chmod or recursive remove.
import { chmod, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { ONLY_LATEST_MAJOR } from './lib/release-preflight';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { RELEASE_WORKFLOW } from './release-workflow';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Step {
  readonly name?: string;
  readonly run?: string;
}
const workflow = Bun.YAML.parse(await Bun.file(`${repoRoot()}/${RELEASE_WORKFLOW}`).text()) as {
  readonly jobs: Readonly<Record<string, { readonly steps: readonly Step[] }>>;
};
const steps = workflow.jobs['check']?.steps ?? [];
const at = (name: string): number => steps.findIndex((step) => step.name === name);
const ON_MAIN = at('the tagged commit is on main, or a prerelease on next');
const DIST_TAG = at('the dist-tag this version publishes under');

let bin = '';
beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), 'release-main-only-'));
  // `gh api …/compare/<branch>...<sha> --jq .ahead_by`: AHEAD_<branch>, or a refused call.
  await Bun.write(
    join(bin, 'gh'),
    '#!/usr/bin/env bash\ncase "$2" in\n  */compare/main...*) answer="$AHEAD_main" ;;\n  */compare/next...*) answer="$AHEAD_next" ;;\nesac\n[ -n "$answer" ] || exit 1\necho "$answer"\n',
  );
  // `bun run X` with a preload that answers the registry: data in a file, never text spliced in.
  await Bun.write(
    join(bin, 'registry.ts'),
    "const latest = Bun.env['LATEST'];\nglobalThis.fetch = (async () => new Response(JSON.stringify({ 'dist-tags': { latest } }))) as unknown as typeof fetch;\n",
  );
  await Bun.write(
    join(bin, 'bun'),
    '#!/usr/bin/env bash\n[ "$1" = run ] && shift\nexec "$REAL_BUN" run --preload "$REGISTRY" "$@"\n',
  );
  for (const name of ['gh', 'bun']) await chmod(join(bin, name), 0o755);
});
afterAll(() => rm(bin, { recursive: true, force: true }));

const run = (index: number, env: Readonly<Record<string, string>>) => {
  const child = Bun.spawnSync(['bash', '-c', steps[index]?.run ?? 'exit 99'], {
    cwd: repoRoot(),
    env: {
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      RUNNER_TEMP: bin,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_OUTPUT: join(bin, 'output'),
      REAL_BUN: process.execPath,
      REGISTRY: join(bin, 'registry.ts'),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  });
  return { code: child.exitCode, out: `${child.stdout.toString()}${child.stderr.toString()}` };
};

test('unit · release.yml asks both before the publish job, and before it waits on ci', () => {
  expect(ON_MAIN).toBeGreaterThan(-1);
  expect(DIST_TAG).toBeGreaterThan(ON_MAIN);
  expect(at("require ci.yml's run to have passed on the tagged commit")).toBeGreaterThan(DIST_TAG);
});

describe.skipIf(process.platform === 'win32' || Bun.which('jq') === null)(
  'unit · release.yml, run over a tag',
  () => {
    test('a tag on main is a release', () => {
      expect(run(ON_MAIN, { VERSION: '33.2.1', AHEAD_main: '0' }).code).toBe(0);
    });

    test('a tag on any other branch is refused in one sentence, `next` included', () => {
      const { code, out } = run(ON_MAIN, {
        VERSION: '32.2.4',
        AHEAD_main: '3',
        AHEAD_next: '0',
      });
      expect(code).toBe(1);
      expect(out).toContain(
        `::error::v32.2.4 is not on main — not publishing: ${ONLY_LATEST_MAJOR}`,
      );
    });

    test('a prerelease may be on next, and nowhere else', () => {
      const VERSION = '34.0.0-next.1';
      expect(run(ON_MAIN, { VERSION, AHEAD_main: '9', AHEAD_next: '0' }).code).toBe(0);
      expect(run(ON_MAIN, { VERSION, AHEAD_main: '9', AHEAD_next: '2' }).code).toBe(1);
    });

    test('a comparison GitHub would not answer publishes nothing', () => {
      expect(run(ON_MAIN, { VERSION: '33.2.1' }).code).toBe(1);
    });

    test('a version of an older major than npm`s latest earns no dist-tag and stops the run', () => {
      const { code, out } = run(DIST_TAG, { VERSION: '32.2.4', LATEST: '33.2.0' });
      expect(code).toBe(1);
      expect(out).toContain('::error::not publishing 32.2.4');
      expect(out).toContain(ONLY_LATEST_MAJOR);
      expect(out).not.toContain('under dist-tag');
    });

    test('the latest major publishes as latest, a prerelease as next', async () => {
      const patch = run(DIST_TAG, { VERSION: '33.2.1', LATEST: '33.2.0' });
      expect([patch.code, patch.out]).toEqual([0, 'publishing 33.2.1 under dist-tag latest\n']);
      const next = run(DIST_TAG, { VERSION: '34.0.0-next.1', LATEST: '33.2.0' });
      expect([next.code, next.out]).toEqual([0, 'publishing 34.0.0-next.1 under dist-tag next\n']);
      expect(await Bun.file(join(bin, 'output')).text()).toBe('tag=latest\ntag=next\n');
    });
  },
);
