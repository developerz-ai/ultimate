// `.github/workflows/registry-audit.yml`'s first step, RUN: its real `run:` script under bash with a
// `gh` and a `sleep` of the test's on PATH. The daily audit that asked npm while a release was being
// published filed an alarm for every package, three times out of three (#923, #1096, #1864).

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { readWorkflow } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, run } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

const steps = (await readWorkflow('registry-audit.yml')).jobs?.['audit']?.steps ?? [];
const script = steps[0]?.run ?? '';

/**
 * The step over `looks`: each one the workflows that have a run going, and the last one for good. `gh`
 * is asked three times a look, and `sleep` moves on to the next.
 */
async function wait(looks: readonly (readonly string[])[], broken = '') {
  const dir = await trees.make('registry-audit-wait-');
  for (const [at, going] of looks.entries())
    await Bun.write(join(dir, `look-${String(at)}`), going.map((name) => `${name}\n`).join(''));
  const gh = `#!/usr/bin/env bash
if [ "$4" = "$BROKEN" ] || [ "$1" = "$BROKEN" ]; then echo 'HTTP 502' >&2; exit 1; fi
look="$(cat "$DIR/slept" 2>/dev/null | wc -l)"
if [ "$*" = 'api repos/o/r/commits/main --jq .sha' ]; then echo "tip-$look"; exit 0; fi
[ -f "$DIR/look-$look" ] || look=${String(looks.length - 1)}
workflow="$4"
if grep -qx "$workflow" "$DIR/look-$look"; then status=in_progress; else status=completed; fi
echo "[{\\"status\\":\\"$status\\",\\"url\\":\\"https://run/$workflow\\"}]"
`;
  await Bun.write(join(dir, 'bin/gh'), gh);
  await Bun.write(join(dir, 'bin/sleep'), '#!/usr/bin/env bash\necho "$1" >> "$DIR/slept"\n');
  for (const name of ['gh', 'sleep']) await chmod(join(dir, 'bin', name), 0o755);
  await Bun.write(join(dir, 'step.sh'), script);
  const env = {
    PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
    DIR: dir,
    BROKEN: broken,
    GH_REPO: 'o/r',
    GITHUB_OUTPUT: join(dir, 'output'),
  };
  const result = await run(['bash', join(dir, 'step.sh')], { cwd: dir, env });
  const slept = Bun.file(join(dir, 'slept'));
  const waits = (await slept.exists()) ? (await slept.text()).trim().split('\n').map(Number) : [];
  const seconds = waits.reduce((sum, one) => sum + one, 0);
  const output = Bun.file(join(dir, 'output'));
  const sha = (await output.exists()) ? (await output.text()).trim().replace('sha=', '') : '';
  return { ok: result.ok, output: result.output, waits: waits.length, seconds, sha };
}

describe('unit · registry-audit.yml · the audit waits for a release on its way', () => {
  test('nothing is running, twice in a row: half a minute, and the audit', async () => {
    expect(await wait([[]])).toEqual({
      ...{ ok: true, output: '', waits: 1, seconds: 30 },
      sha: 'tip-0',
    });
  });

  // release-tag.yml is created 1 to 3 s after ci.yml ends (16 releases, 2026-12-16 to 30). A first
  // look between the two saw nothing running and filed the alarm.
  test('a first look that falls between two runs of a release is not the last', async () => {
    const answer = await wait([[], ['release-tag.yml'], ['release.yml'], []]);

    expect(answer.output).toContain('https://run/release-tag.yml');
    expect(answer.output).toContain('https://run/release.yml');
    expect(answer.waits).toBe(4);
  });

  test('from the merge to the publish, across the gap between two runs', async () => {
    const answer = await wait([['ci.yml'], ['release-tag.yml'], [], ['release.yml'], []]);

    expect(answer.ok).toBe(true);
    expect(answer.output).toContain('https://run/release.yml');
    // Four looks saw or followed a run, and the second quiet one ends it.
    expect(answer.waits).toBe(5);
  });

  // A release merged after the last look, its ci.yml not listed yet: main as it stands then stamps a
  // version npm was never going to have, and the alarm named a repair that raced the publish.
  test('the commit audited is the one the first quiet look saw, never one merged since', async () => {
    expect((await wait([['ci.yml'], ['release.yml'], []])).sha).toBe('tip-2');
    expect((await wait([[], ['ci.yml'], []])).sha).toBe('tip-2');
  });

  test('a wait that gave up names no commit: the branch is audited as it stands', async () => {
    expect((await wait([['release.yml']])).sha).toBe('');
    expect((await wait([[]], 'api')).sha).toBe('');
  });

  test('a run that never ends holds the audit half an hour, not the morning', async () => {
    const answer = await wait([['release.yml']]);

    expect(answer.ok).toBe(true);
    expect(answer.seconds).toBe(1_800);
    expect(answer.output).toContain('::warning::');
  });

  test.each(['ci.yml', 'release-tag.yml', 'release.yml'])(
    'GitHub does not list %s: the audit runs, and says what it does not know',
    async (workflow) => {
      const answer = await wait([[]], workflow);

      expect(answer.ok).toBe(true);
      expect(answer.output).toContain('does not know whether a release is on its way');
    },
  );

  test('it comes before the audit, which files the alarm', () => {
    expect(steps.findIndex((step) => step.run === script)).toBe(0);
    expect(steps.findIndex((step) => step.id === 'audit')).toBeGreaterThan(0);
  });
});
