// The shape of `.github/workflows/flake-hunt.yml` that keeps the weekly hunt honest: off the gate,
// both suites shuffled four times, a red round's exit kept (`pipefail`) and its document uploaded,
// `issues: write` held by the filing job alone, and quiet issues closed there, after the filing and on
// `main` only. Reads the REAL workflow.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { KEPT_DAYS } from './flake-hunt-history';
import { HUNT_ROUNDS, HUNT_SUITES } from './flake-hunt-round';
import { QUIET_ROUNDS } from './flake-hunt-verdict';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Step {
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly with?: Readonly<Record<string, unknown>>;
}

interface Job {
  readonly needs?: string;
  readonly if?: string;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly strategy?: { readonly matrix?: Readonly<Record<string, readonly unknown[]>> };
  readonly steps?: readonly Step[];
}

interface Workflow {
  readonly on?: Readonly<Record<string, unknown>>;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly jobs?: Readonly<Record<string, Job>>;
}

const text = await Bun.file(`${repoRoot()}/.github/workflows/flake-hunt.yml`).text();
const workflow = Bun.YAML.parse(text) as Workflow;
const round = workflow.jobs?.['round'];
const file = workflow.jobs?.['file'];
/** GitHub's expression for "after a red job too", spelt once: its `${` is not a template. */
const NOT_CANCELLED = ['$', '{{ !cancelled() }}'].join('');
const hunt = round?.steps?.find((step) => step.run?.includes('scripts/flake-hunt.ts run'));

describe('unit · flake-hunt.yml is weekly and never a gate', () => {
  test('a schedule and a manual dispatch, nothing a push or a PR starts', () => {
    expect(Object.keys(workflow.on ?? {}).sort()).toEqual(['schedule', 'workflow_dispatch']);
  });

  // A daily cron would run four rounds a night: the bar reads four weekly runs (finished-github.ts).
  test('the schedule is one weekly cron', () => {
    const schedule = workflow.on?.['schedule'] as readonly { readonly cron?: string }[] | undefined;
    expect(schedule?.length).toBe(1);
    expect(schedule?.[0]?.cron).toMatch(/^\d+ \d+ \* \* [0-6]$/);
  });

  // Four, weekly, since 2026-11-28 (two a night before): each round shuffles under a fresh seed, so
  // the four weekly runs the `tests-deterministic` row (`scripts/finished-github.ts`) reads are
  // sixteen orders a suite.
  test('both suites, four rounds each', () => {
    expect(round?.strategy?.matrix?.['suite']).toEqual(['unit', 'live']);
    expect(round?.strategy?.matrix?.['round']).toEqual([1, 2, 3, 4]);
  });

  // `flake-hunt-history.ts` closes nothing over a hunt that lacks one of these.
  test('the rounds a hunt is held to are the ones the matrix runs', () => {
    expect(round?.strategy?.matrix).toEqual({ suite: [...HUNT_SUITES], round: [...HUNT_ROUNDS] });
  });
});

describe('unit · a red round stays red and reaches the filing job', () => {
  test('the round step keeps its exit through tee', () => {
    expect(hunt?.shell).toBe('bash');
    expect(hunt?.run).toContain('set -o pipefail');
  });

  test('the round document is uploaded and filed after a red round too', () => {
    const upload = round?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.if).toBe(NOT_CANCELLED);
    expect(file?.needs).toBe('round');
    expect(file?.if).toBe(NOT_CANCELLED);
    expect(file?.steps?.some((step) => step.run?.includes('scripts/flake-hunt.ts file'))).toBe(
      true,
    );
  });
});

describe('unit · an issue whose test went quiet closes itself', () => {
  const steps = file?.steps ?? [];
  const at = (command: string): number =>
    steps.findIndex((step) => step.run?.includes(`scripts/flake-hunt.ts ${command}`));

  test('after the filing, of main alone, for real', () => {
    const close = steps[at('close')];
    expect(at('close')).toBeGreaterThan(at('file'));
    // No `always()`: a red filing leaves every issue as it is.
    expect(close?.if).toBe(['$', "{{ github.ref == 'refs/heads/main' }}"].join(''));
    expect(close?.run).toBe('bun run scripts/flake-hunt.ts close "$RUNNER_TEMP"/rounds/*.json');
  });

  // Two weeks of documents held eight rounds a suite, so sixteen were never reached.
  test('the rounds are kept until enough of them are there, a missed month included', () => {
    const upload = round?.steps?.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
    const weekly = round?.strategy?.matrix?.['round']?.length ?? 0;
    const daysToClose = Math.ceil(QUIET_ROUNDS / weekly) * 7;
    expect(upload?.with?.['retention-days']).toBe(KEPT_DAYS);
    expect(KEPT_DAYS).toBeGreaterThanOrEqual(daysToClose + 31);
  });
});

describe('unit · least privilege', () => {
  test('read-only at the top; issues: write on the filing job alone', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(round?.permissions).toBeUndefined();
    expect(file?.permissions).toEqual({ actions: 'read', contents: 'read', issues: 'write' });
  });
});
