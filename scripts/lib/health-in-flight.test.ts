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
const ciGoing = async () => ({ ci: { ok: true, data: { runs: [GOING] } }, expectedSha: SHA });
const publishing = async () => ({ tagCommit: SHA, runs: [GOING] });
const awaitingTag = async () => ({
  releaseDue: { ok: true, data: { lastTag: 'v3.0.0', reason: 'awaiting_tag' } },
});

describe('unit · health · a run gh has no conclusion for has not ended', () => {
  test('`gh run list` prints an empty one, and it is read as none', () => {
    expect(IN_PROGRESS_LIST).toContain('"conclusion":""');
    expect(narrowRuns(JSON.parse(IN_PROGRESS_LIST))[0]?.conclusion).toBeNull();
  });

  test('a publish, a demo deploy and a weekly run still going are no failure', async () => {
    const runs = [{ ...GOING, event: 'workflow_run' }];
    const row = await world({
      'last-tag-published': publishing,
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
    const row = await world({
      'main-green': ciGoing,
      'stamped-version-tagged': awaitingTag,
      'npm-serves-tree': async () => behind(false),
    });

    expect(row('stamped-version-tagged')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.reason).toContain('ci.yml is still judging');
  });

  test('tagged, release.yml still running: no verdict, and it says who publishes', async () => {
    const row = await world({
      'last-tag-published': publishing,
      'npm-serves-tree': async () => behind(true),
    });

    expect(row('npm-serves-tree')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.reason).toContain('release.yml is still publishing');
  });

  test('nothing is running: npm lacks the release, and that is unhealthy, each code once', async () => {
    const row = await world({ 'npm-serves-tree': async () => behind(true) });

    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
    expect(row('npm-serves-tree')?.reason).toContain('(X_REGISTRY_VERSION_BEHIND ×2)');
  });

  test('main is green and the release has no tag: unhealthy, whatever else is said', async () => {
    const row = await world({
      'stamped-version-tagged': awaitingTag,
      'npm-serves-tree': async () => behind(false),
    });

    expect(row('stamped-version-tagged')?.verdict).toBe('unhealthy');
    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
  });

  test('a package npm never had is not on its way, though a publish is running', async () => {
    const row = await world({
      'last-tag-published': publishing,
      'npm-serves-tree': async () => behind(true, 'absent'),
    });

    expect(row('npm-serves-tree')?.verdict).toBe('unhealthy');
  });

  test('a checkout older than npm is told to pull, and is no verdict on npm', async () => {
    const audit = {
      ok: false,
      findings: [{ code: 'X_REGISTRY_LATEST_DRIFT' }],
      data: {
        states: [
          { name: '@ultimat3/core', version: '3.0.0', latest: '3.1.0', kind: 'ok', tagged: true },
        ],
      },
    };
    const row = await world({ 'npm-serves-tree': async () => ({ audit }) });

    expect(row('npm-serves-tree')?.verdict).toBe('unverdicted');
    expect(row('npm-serves-tree')?.fix).toStartWith('git switch main && git pull --ff-only');
  });

  test('a prerelease and a package with no latest are not older than npm', () => {
    const states = [
      { name: 'a', version: '4.0.0-next.1', latest: '4.0.0', kind: 'ok', tagged: true },
      { name: 'b', version: '3.0.0', latest: 'none', kind: 'ok', tagged: true },
    ];
    expect(newerOnNpm({ ok: false, findings: [], states })).toBeUndefined();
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
});

test('unit · health · codes are counted, not repeated', () => {
  expect(codeCounts(['A', 'B', 'A', 'A'])).toBe('A ×3, B');
  expect(codeCounts([])).toBe('');
});
