// Which test files the `flaky` CI job reruns — the ones a pull request changed, of the suites the
// unit parts run, as anchored paths, over fixed lists — and the job in ci.yml that reruns them.

import { describe, expect, test } from 'bun:test';
import { bareTestPaths } from '../bun-test-paths';
import { jobOf, readWorkflow, text } from '../ci-workflow-read';
import {
  RERUN_LEAST,
  RERUN_MOST,
  RERUN_WALL_MS,
  type RerunPlan,
  rerunPaths,
  rerunPlan,
} from './rerun-changed';

const present = (): boolean => true;

describe('unit · ci · the changed test files the flaky job reruns', () => {
  test('keeps changed unit, contract and job test files, anchored, sorted and once each', () => {
    expect(
      rerunPaths(
        [
          'scripts/verify.test.ts',
          'packages/core/src/errors.test.ts',
          'packages/ui/src/button.test.tsx',
          'packages/db/src/ledger.contract.test.ts',
          'packages/jobs/src/retry.job.test.ts',
          'packages/core/src/errors.test.ts',
        ],
        present,
      ),
    ).toEqual([
      './packages/core/src/errors.test.ts',
      './packages/db/src/ledger.contract.test.ts',
      './packages/jobs/src/retry.job.test.ts',
      './packages/ui/src/button.test.tsx',
      './scripts/verify.test.ts',
    ]);
  });

  test('drops sources, the suites that need more than one database, and nested apps', () => {
    expect(
      rerunPaths(
        [
          'packages/core/src/errors.ts',
          'packages/db/src/replica.live.test.ts',
          'packages/testing/e2e/cdp-browser.e2e.test.ts',
          'packages/cli/e2e/upgrade.test.ts',
          'packages/ai/src/answer.eval.test.ts',
          'examples/dummy/apps/web/island-bytes.test.ts',
          'dummy/docs-site/guards/island-mount-clears.test.ts',
          'packages/core/dist/errors.test.ts',
          'wiki/Testing.md',
        ],
        present,
      ),
    ).toEqual([]);
  });

  // A pull request that deletes a test lists it in its diff; `bun test` handed a missing path is
  // red for a reason no rerun found.
  test('drops a changed file the checkout no longer has', () => {
    const exists = (path: string): boolean => path !== 'scripts/gone.test.ts';
    expect(rerunPaths(['scripts/gone.test.ts', 'scripts/kept.test.ts'], exists)).toEqual([
      './scripts/kept.test.ts',
    ]);
  });

  test('reads a Windows separator and a CRLF line as the same path', () => {
    expect(rerunPaths(['scripts\\lib\\args.test.ts\r'], present)).toEqual([
      './scripts/lib/args.test.ts',
    ]);
  });

  test('an empty diff reruns nothing', () => {
    expect(rerunPaths([], present)).toEqual([]);
  });
});

describe('unit · ci · how often each changed test file runs', () => {
  const many = (count: number): string[] =>
    Array.from({ length: count }, (_, at) => `./scripts/t${String(at).padStart(4, '0')}.test.ts`);
  const costing = (paths: readonly string[], ms: (at: number) => number): Record<string, number> =>
    Object.fromEntries(paths.map((path, at) => [path.slice(2), ms(at)]));
  const timesOf = (plan: RerunPlan): Map<string, number> =>
    new Map(plan.groups.flatMap((one) => one.paths.map((path) => [path, one.times] as const)));

  test('an ordinary pull request: every file five times', () => {
    const paths = many(30);
    expect(
      rerunPlan(
        paths,
        costing(paths, () => 900),
      ).groups,
    ).toEqual([{ times: 5, paths }]);
    expect(rerunPlan([], {})).toEqual({ groups: [], estimateMs: 0 });
  });

  // It was the first 40 of the sorted list, and a notice: 210 of 250 were never rerun, one of them
  // a test that failed on every run but its first.
  test('no file is ever left out: each is in one group, and runs twice at least', () => {
    for (const [count, ms] of [
      [250, 1_100],
      [900, 2_000],
    ] as const) {
      const paths = many(count);
      const plan = rerunPlan(
        paths,
        costing(paths, (at) => ms + (at % 7) * 400),
      );
      const times = timesOf(plan);
      expect([...times.keys()].sort()).toEqual(paths);
      expect(plan.groups.flatMap((one) => one.paths)).toHaveLength(count);
      expect(Math.min(...times.values())).toBe(RERUN_LEAST);
    }
  });

  test('when time is short the cheap files keep their five runs, and the estimate stays inside', () => {
    const paths = many(250);
    const cost = (at: number): number => (at % 25 === 0 ? 9_000 : 300);
    const plan = rerunPlan(paths, costing(paths, cost));
    const times = timesOf(plan);
    const cheap = paths.filter((_, at) => cost(at) === 300);
    expect(new Set(cheap.map((path) => times.get(path)))).toEqual(new Set([RERUN_MOST]));
    expect(times.get('./scripts/t0225.test.ts')).toBe(RERUN_LEAST);
    expect(plan.estimateMs).toBeLessThanOrEqual(RERUN_WALL_MS);
    expect(plan.estimateMs).toBeGreaterThan(RERUN_WALL_MS * 0.9);
  });

  // One file's runs follow each other in one process: four idle cores do not shorten them.
  test('a file is judged by its own length too: 72 s run three times, not five', () => {
    const [path = ''] = many(1);
    expect(
      rerunPlan(
        [path],
        costing([path], () => 72_000),
      ),
    ).toEqual({
      groups: [{ times: 3, paths: [path] }],
      estimateMs: 216_000,
    });
  });

  // The one that stayed at two runs was forgotten when the last file was judged: 226 s, it said.
  test('a dear file that stays behind still counts when the next one is judged', () => {
    const paths = many(2);
    const plan = rerunPlan(
      paths,
      costing(paths, () => 60_000),
    );
    expect(plan).toEqual({ groups: [{ times: 2, paths }], estimateMs: 120_000 });
  });

  test('two runs of everything may take longer than the time meant for it, and still all run', () => {
    const paths = many(900);
    const plan = rerunPlan(
      paths,
      costing(paths, () => 2_000),
    );
    expect(plan.groups).toEqual([{ times: RERUN_LEAST, paths }]);
    expect(plan.estimateMs).toBeGreaterThan(RERUN_WALL_MS);
  });

  test('a new file, never measured, counts as the median of the others', () => {
    const [known = '', fresh = ''] = many(2);
    const alone = rerunPlan(
      [known],
      costing([known], () => 1_000),
    ).estimateMs;
    expect(rerunPlan([known, fresh], { [known.slice(2)]: 1_000 }).estimateMs).toBe(alone);
  });
});

const ci = await readWorkflow('ci.yml');

describe('unit · ci.yml · the flaky job reruns a pull request`s changed test files', () => {
  const flaky = jobOf(ci, 'flaky');
  const steps = flaky.steps ?? [];
  const index = (needle: string): number =>
    steps.findIndex((step) => text(step.run).includes(needle));
  const rerun = steps[index('bun test --parallel --rerun-each')];

  test('a pull request only, on a free runner, waiting on nothing', () => {
    expect(flaky.if).toBe("github.event_name == 'pull_request'");
    expect(flaky['runs-on']).toBe('ubuntu-latest');
    expect(flaky.needs).toBeUndefined();
  });

  test('the files are the diff`s, chosen by rerun-changed.ts, and nothing else', () => {
    const diff = index('git diff --no-renames --name-only HEAD^1 HEAD');
    const select = index('scripts/lib/ci/rerun-changed.ts "$RUNNER_TEMP/changed.txt" --json');
    expect(diff).toBeGreaterThanOrEqual(0);
    expect(select).toBeGreaterThan(diff);
    expect(steps.indexOf(rerun ?? {})).toBeGreaterThan(select);
    expect(text(rerun?.run)).toContain(
      `bun test --parallel --rerun-each "$times" "\${paths[@]}" < /dev/null || failed=1`,
    );
    expect(text(rerun?.run)).toContain('exit "$failed"');
    expect(bareTestPaths(text(rerun?.run))).toEqual([]);
    // Every group of the plan is run, and nothing of it is dropped on the way.
    expect(text(rerun?.run)).toContain('.data.groups | to_entries[]');
    expect(JSON.stringify(flaky)).not.toContain('skipped=');
    const checkout = steps.find((step) => text(step.uses).startsWith('actions/checkout@'));
    expect(checkout?.with?.['fetch-depth']).toBe(2);
  });

  // No test file changed: every step past the diff is skipped, the install included; none kept by
  // the selection, everything past it.
  test('skipped past the diff when no test file changed, and past the choice when none is kept', () => {
    const diff = steps.findIndex((step) => step.id === 'diff');
    const select = steps.findIndex((step) => step.id === 'select');
    expect(diff).toBeGreaterThanOrEqual(0);
    expect(select).toBeGreaterThan(diff + 1);
    for (const step of steps.slice(diff + 1, select + 1)) {
      expect(step.if).toBe("steps.diff.outputs.tests == 'true'");
    }
    expect(steps.slice(select + 1).length).toBeGreaterThan(0);
    for (const step of steps.slice(select + 1)) {
      expect(step.if).toBe("steps.select.outputs.any == 'true'");
    }
    expect(JSON.stringify(flaky)).not.toContain('secrets.');
  });
});
