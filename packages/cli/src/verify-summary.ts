// The one line a run ends on: how many steps passed, which were skipped, what the green ones still
// said, and before all of it the files that never ran. `verify-run.ts` prints it for a run,
// `verify-merge.ts` for the merged parts, `test-shards.ts` its opening for `x test`.

import { msg } from './messages';
import type { StepResult } from './output';

/** Test files no step can vouch for: they never ran to their end. */
export const neverRanIn = (steps: readonly Pick<StepResult, 'neverRan'>[]): number =>
  steps.reduce((sum, step) => sum + (step.neverRan ?? 0), 0);

/**
 * `summary`, opened by how many files never ran and in which steps. First, because "all 21 steps
 * passed" is where a reader stops: a run a `process.exit(0)` cut short is no proof of those files.
 */
export function withNeverRan(
  summary: string,
  steps: readonly Pick<StepResult, 'name' | 'neverRan'>[],
): string {
  const count = neverRanIn(steps);
  if (count === 0) return summary;
  const names = steps.filter((step) => step.neverRan !== undefined).map((step) => step.name);
  return msg('cli.test.neverRan', { count, names: names.join(', '), summary });
}

/**
 * A green summary over steps that still said something: how many findings and warnings, and which
 * steps hold them. "all 21 steps passed" alone reads as nothing left to look at.
 */
function withNotes(summary: string, results: readonly StepResult[]): string {
  const count = (of: (step: StepResult) => number): number =>
    results.reduce((sum, step) => sum + of(step), 0);
  const findings = count((step) => step.findings.length);
  const warnings = count((step) => step.warnings?.length ?? 0);
  if (findings + warnings === 0) return summary;
  const notes = [
    ...(findings === 0 ? [] : [msg('cli.verify.noteFindings', { count: findings })]),
    ...(warnings === 0 ? [] : [msg('cli.verify.noteWarnings', { count: warnings })]),
  ].join(', ');
  const names = results
    .filter((step) => step.findings.length > 0 || (step.warnings?.length ?? 0) > 0)
    .map((step) => step.name)
    .join(', ');
  return msg('cli.verify.noted', { summary, notes, names });
}

interface SummaryInput {
  readonly results: readonly StepResult[];
  readonly failed: readonly string[];
  readonly skipped: readonly string[];
  readonly totalMs: number;
}

/**
 * What the counts are allowed to claim. A step that does not apply is recorded green so the run
 * continues, and the summary counted it among the "all 17 steps passed" — so a repo whose `job`
 * and `eval` suites do not exist reported the same line as a repo where both ran. `--json` carried
 * the per-step flag all along; the one line every reader actually sees did not, which is how a
 * vacuous gate stayed invisible. It names the skipped steps, not just how many: "17/17" is worth
 * something only when the gap is visible in the same glance.
 */
function stepCounts(input: SummaryInput): string {
  const params = {
    count: input.results.length,
    passed: input.results.filter((step) => step.ok && step.skipped !== true).length,
    failed: input.failed.length,
    skipped: input.skipped.length,
    names: input.skipped.join(', '),
    ms: input.totalMs,
  };
  // An empty list has no step that passed: `x verify --changed` over a diff that names none.
  if (input.results.length === 0) return msg('cli.verify.noStep');
  const clean = input.skipped.length === 0;
  if (input.failed.length === 0) {
    const summary = msg(clean ? 'cli.verify.pass' : 'cli.verify.passSkipped', params);
    return withNotes(summary, input.results);
  }
  return msg(clean ? 'cli.verify.fail' : 'cli.verify.failSkipped', params);
}

/** The gate's last line. */
export const verifySummary = (input: SummaryInput): string =>
  withNeverRan(stepCounts(input), input.results);
