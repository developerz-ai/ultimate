// The minutes between a release's merge and npm, and the states beside them that look like it. The
// runs are spelt as `gh run list --json` prints them: a run still going has the conclusion `""`.

import { describe, expect, test } from 'bun:test';
import { IN_PROGRESS_LIST } from '../../packages/cli/src/ci-runs-fixture';
import { healthAt } from '../health';
import { healthyReaders } from './health-fixture';
import { codeCounts, demoRunToJudge, newerOnNpm } from './health-in-flight';
import { narrowRuns } from './health-narrow';
import type { RowId, RowVerdict } from './health-rule';

const SHA = 'a'.repeat(40);
const GOING = { conclusion: '', status: 'in_progress', headSha: SHA, databaseId: 9 };
const behind = (tagged: boolean, kind = 'behind') => ({
  head: SHA,
  audit: {
    ok: false,
    findings: ['core', 'schema'].map(() => ({ code: 'X_REGISTRY_VERSION_BEHIND' })),
    data: {
      states: ['core', 'schema'].map((name) => ({
        name: `@ultimat3/${name}`,
        version: '3.1.0',
        latest: '3.0.0',
        kind,
        tagged,
      })),
    },
  },
});

const world = async (
  overrides: Parameters<typeof healthAt>[1],
): Promise<(row: RowId) => RowVerdict | undefined> => {
  const result = await healthAt('.', { ...healthyReaders(), ...overrides });
  const { rows } = result.data as { readonly rows: readonly RowVerdict[] };
  return (row) => rows.find((one) => one.row === row);
};
const RELEASE = { ...GOING, displayTitle: 'chore: release 3.1.0 (#2)' };
const PUSH = { ...GOING, displayTitle: 'docs: say when a release is cut (#3)' };
const ended = (run: object, conclusion: string) => ({ ...run, conclusion, status: 'completed' });
const publishing = async (tag = 'v3.1.0') => ({
  tagCommit: SHA,
  runs: [{ ...GOING, headBranch: tag }],
});
const awaitingTag =
  (...ciRuns: readonly object[]) =>
  async () => ({
    releaseDue: { ok: true, data: { lastTag: 'v3.0.0', stamped: '3.1.0', reason: 'awaiting_tag' } },
    ciRuns,
  });

describe('unit · health · a run gh has no conclusion for has not ended', () => {
  test('`gh run list` prints an empty one, and it is read as none', () => {
    expect(IN_PROGRESS_LIST).toContain('"conclusion":""');
    expect(narrowRuns(JSON.parse(IN_PROGRESS_LIST))[0]?.conclusion).toBeNull();
  });

  test('a publish, a demo deploy and a weekly run still going are no failure', async () => {
    const runs = [{ ...GOING, event: 'workflow_run' }];
    const row = await world({
      'last-tag-published': () => publishing(),
      'demo-shipped': async () => ({ runs }),
      bench: async () => ({ runs }),
    });

    expect(row('last-tag-published')?.verdict).toBe('unverdicted');
    expect(row('demo-shipped')?.verdict).toBe('unverdicted');
    expect(row('bench')?.verdict).toBe('unverdicted');
  });
});

describe('unit · health · a release on its way to npm', () => {
  test('merged, its ci.yml still running: neither the tag nor npm is asked for yet', async () => {
    // A push merged after it is judged beside it, and is the newer run of the two.
    for (const runs of [[RELEASE], [PUSH, RELEASE], [ended(PUSH, 'success'), RELEASE]]) {
      const row = await world({
        'stamped-version-tagged': awaitingTag(...runs),
        'npm-serves-tree': async () => behind(false),
      });

      expect(row('stamped-version-tagged')?.verdict).toBe('unverdicted');
      expect(row('npm-serves-tree')?.verdict).toBe('unverdicted');
      expect(row('npm-serves-tree')?.reason).toContain('ci.yml is still judging the release');
    }
  });

  // Only the release commit is ever tagged: the run of a later push brings no tag.
  test('its ci.yml is over, and only a later push is judged: untagged is unhealthy', async () => {
    for (const conclusion of ['success', 'failure']) {
      const row = await world({
        'main-green': async () => ({ ci: { ok: true, data: { runs: [PUSH] } }, expectedSha: SHA }),
        'stamped-version-tagged': awaitingTag(PUSH, ended(RELEASE, conclusion)),
        'npm-serves-tree': async () => behind(false),
      });

      expect(row('stamped-version-tagged')?.verdict).toBe('unhealthy');
      expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
    }
  });

  // The tag runs are read first: one that started since is in neither list, and a release on its way
  // was filed as one nobody tagged.
  test('its ci.yml passed a moment ago and no tag run is listed: no verdict, for five minutes', async () => {
    const passed = (minutes: number) => ({
      ...ended(RELEASE, 'success'),
      updatedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    });
    for (const [minutes, verdict] of [
      [0, 'unverdicted'],
      [4, 'unverdicted'],
      [6, 'unhealthy'],
    ] as const) {
      const row = await world({
        'stamped-version-tagged': awaitingTag(passed(minutes)),
        'npm-serves-tree': async () => behind(false),
      });
      expect(row('stamped-version-tagged')?.verdict).toBe(verdict);
      expect(row('npm-serves-tree')?.verdict).toBe(verdict);
    }
    // A red one hands nothing on, however fresh.
    const row = await world({
      'stamped-version-tagged': awaitingTag({ ...passed(0), conclusion: 'failure' }),
    });
    expect(row('stamped-version-tagged')?.verdict).toBe('unhealthy');
  });

  // Re-run by hand, or red the first time: it tags the release before, if anything.
  test('the ci.yml that runs is an older release`s: 3.1.0 has none that would tag it', async () => {
    for (const title of ['chore: release 3.0.0 (#1)', 'chore: release 3.1.01 (#1)']) {
      const row = await world({
        'stamped-version-tagged': awaitingTag({ ...RELEASE, displayTitle: title }),
        'npm-serves-tree': async () => behind(false),
      });

      expect(row('stamped-version-tagged')?.verdict).toBe('unhealthy');
      expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
    }
  });

  test('a list of ci.yml runs GitHub did not give is no answer, never "nothing runs"', async () => {
    const read = async () => ({ ...(await awaitingTag()()), ciRuns: undefined });
    const result = await healthAt('.', { ...healthyReaders(), 'stamped-version-tagged': read });
    expect(result.ok).toBe(false);
    expect(result.findings?.[0]?.code).toBe('X_HEALTH_ROW_UNREADABLE');
  });

  test('tagged, release.yml still running: no verdict, and it says who publishes', async () => {
    const row = await world({
      'last-tag-published': () => publishing(),
      'npm-serves-tree': async () => behind(true),
    });

    expect(row('npm-serves-tree')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.reason).toContain('release.yml is still publishing');
  });

  test('it publishes a newer tag, not the release this checkout stamps: unhealthy', async () => {
    const row = await world({
      'last-tag-published': () => publishing('v3.2.0'),
      'npm-serves-tree': async () => behind(true),
    });

    expect(row('last-tag-published')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
  });

  test('nothing is running: npm lacks the release, and that is unhealthy, each code once', async () => {
    const row = await world({ 'npm-serves-tree': async () => behind(true) });

    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
    expect(row('npm-serves-tree')?.reason).toContain('(X_REGISTRY_VERSION_BEHIND ×2)');
  });

  test('main is green and the release has no tag: unhealthy, whatever else is said', async () => {
    const row = await world({
      'stamped-version-tagged': awaitingTag(ended(RELEASE, 'success')),
      'npm-serves-tree': async () => behind(false),
    });

    expect(row('stamped-version-tagged')?.verdict).toBe('unhealthy');
    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
  });

  test('a package npm never had is not on its way, though a publish is running', async () => {
    const row = await world({
      'last-tag-published': () => publishing(),
      'npm-serves-tree': async () => behind(true, 'absent'),
    });

    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
  });

  const DRIFT = 'X_REGISTRY_LATEST_DRIFT';
  const drifted = (latest: readonly string[], codes: readonly string[] = [DRIFT]) => ({
    ok: false,
    findings: codes.map((code) => ({ code })),
    data: {
      states: latest.map((one, at) => ({
        name: `@ultimat3/${String(at)}`,
        version: '3.0.0',
        latest: one,
        kind: 'ok',
        tagged: true,
      })),
    },
  });
  const OLD = 'b'.repeat(40);

  test('a checkout older than npm is told to pull, and is no verdict on npm', async () => {
    const audit = drifted(['3.1.0', '3.1.0']);
    const row = await world({ 'npm-serves-tree': async () => ({ audit, head: OLD }) });

    expect(row('npm-serves-tree')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.fix).toStartWith('git switch main && git pull --ff-only');
  });

  test.each([
    ['npm serves two versions of one set', ['3.1.0', '3.0.0'], OLD],
    ['the checkout is main`s tip, so there is nothing to pull', ['3.1.0', '3.1.0'], SHA],
    ['git did not say what is checked out', ['3.1.0', '3.1.0'], undefined],
  ])('%s: that is drift, and unhealthy', async (_why, latest, head) => {
    const audit = drifted(latest);
    const row = await world({ 'npm-serves-tree': async () => ({ audit, head }) });

    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
    expect(row('npm-serves-tree')?.reason).toContain('X_REGISTRY_LATEST_DRIFT');
  });

  // No pull mends a version published by hand: it is unattested from the tip of main too.
  test('the checkout is older than npm, and that is not all the audit found: unhealthy', async () => {
    const audit = drifted(['3.1.0', '3.1.0'], [DRIFT, 'X_REGISTRY_UNATTESTED']);
    const row = await world({ 'npm-serves-tree': async () => ({ audit, head: OLD }) });

    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
    expect(row('npm-serves-tree')?.reason).toContain('X_REGISTRY_UNATTESTED');
  });

  test('a prerelease and a package with no latest are not older than npm', () => {
    const state = (version: string, latest: string) => ({
      ...{ ok: false, findings: [] },
      states: [{ name: 'a', version, latest, kind: 'ok', tagged: true }],
    });
    expect(newerOnNpm(state('4.0.0-next.1', '4.0.0'))).toBeUndefined();
    expect(newerOnNpm(state('3.0.0', 'none'))).toBeUndefined();
    expect(newerOnNpm(state('3.0.0', '3.0.1'))).toBe('3.0.1');
  });
});

describe('unit · health · the demo deploy that is judged', () => {
  const run = (conclusion: string, title: string) => ({ conclusion, title, event: 'workflow_run' });

  test("the weekly run's skip is passed over: the push of that commit shipped it", async () => {
    const runs = [run('skipped', `deploy ${SHA}`), run('success', `deploy ${SHA}`)];
    expect(demoRunToJudge(runs)).toBe(runs[1]);

    const row = await world({
      'demo-shipped': async () => ({
        runs: runs.map(({ title, ...rest }) => ({ ...rest, displayTitle: title })),
      }),
    });
    expect(row('demo-shipped')?.verdict).toBe('healthy');
  });

  test('a skip of a commit nothing shipped is judged, and an older success does not hide it', () => {
    const runs = [run('skipped', `deploy ${SHA}`), run('success', 'deploy another')];
    expect(demoRunToJudge(runs)).toBe(runs[0]);
  });

  test('a run by hand of the same commit is no push that shipped it', () => {
    const byHand = { ...run('success', `deploy ${SHA}`), event: 'workflow_dispatch' };
    const runs = [run('skipped', `deploy ${SHA}`), byHand];
    expect(demoRunToJudge(runs)).toBe(runs[0]);
  });
});

test('unit · health · codes are counted, not repeated', () => {
  expect(codeCounts(['A', 'B', 'A', 'A'])).toBe('A ×3, B');
  expect(codeCounts([])).toBe('');
});
