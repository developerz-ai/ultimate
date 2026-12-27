// No check runs on `main` alone. A job that answers only after the merge reddens `main` on a green
// pull request — twice on 2026-11-19 (#1272: `deploy-proof`, `tutorial-run`). Every workflow a push
// to `main` starts runs on a pull request too, over the same paths, unless it publishes rather than
// checks; every ci.yml job a push to `main` runs, a pull request runs.

import { describe, expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises'; // why: Bun has no directory listing primitive.
import { expr, jobOf, readWorkflow, text } from './lib/ci-workflow-read';
import { repoRoot } from './lib/run';
import { evaluateIf } from './lib/workflow-if';

/** Push-only on purpose: each publishes what the gate already checked, and answers no diff. */
const PUBLISHERS: Readonly<Record<string, string>> = {
  'wiki.yml':
    'publishes wiki/ to the GitHub wiki; the gate`s doc guards read those pages on every PR',
};

/**
 * The one ci.yml job a pull request skips: a QUESTION about a push, never a check of a tree. Its
 * asking step was a push's alone while the job still ran on every pull request, so skipping the job
 * there drops no check; `packages/cli/src/ci-tested.test.ts` tests the command on both.
 */
const PUSH_QUESTIONS: readonly string[] = ['tested'];

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const triggersOf = async (file: string): Promise<Readonly<Record<string, unknown>>> =>
  record(record(await readWorkflow(file))['on']);

const pushesMain = (push: unknown): boolean => {
  const branches = record(push)['branches'];
  return Array.isArray(branches) && branches.includes('main');
};

const files = (await readdir(`${repoRoot()}/.github/workflows`)).filter((name) =>
  name.endsWith('.yml'),
);

describe('unit · workflows · nothing checks main alone', () => {
  test('every workflow a push to main starts runs on a pull request, over the same paths', async () => {
    const mainOnly: string[] = [];
    const pathsDiffer: string[] = [];
    for (const file of files) {
      const on = await triggersOf(file);
      if (!pushesMain(on['push']) || Object.hasOwn(PUBLISHERS, file)) continue;
      if (!Object.hasOwn(on, 'pull_request')) {
        mainOnly.push(file);
        continue;
      }
      const pushPaths = record(on['push'])['paths'];
      const prPaths = record(on['pull_request'])['paths'];
      if (JSON.stringify(pushPaths) !== JSON.stringify(prPaths)) pathsDiffer.push(file);
    }
    expect(mainOnly, 'add `pull_request:` with the push paths, or a PUBLISHERS row').toEqual([]);
    expect(pathsDiffer, 'a pull request must watch the paths main does').toEqual([]);
  });

  // One group for every push to main let a second merge end the first one's run: its verdict was
  // `cancelled`, and a red the second merge happened to mend was never seen (ci.yml, `concurrency`).
  // And only its FIRST attempt: a re-run of an older one joined the group as its newest member and
  // cancelled the run of the commit at the head of the branch.
  //
  // And a group holds one running and one PENDING run, whatever `cancel-in-progress` says: a newer
  // one takes the pending one's place. Keyed by SHA, a schedule and a dispatch behind the push of one
  // commit were three in one group, so all but a pull request's first attempt have a group to themselves.
  test('no push to main ends the run of another: only a pull request`s newer push does', async () => {
    const answers = (cancel: string, event: string) =>
      ['1', '2'].map((attempt) =>
        evaluateIf(cancel, { 'github.event_name': event, 'github.run_attempt': attempt }),
      );
    const checked: string[] = [];
    for (const file of files) {
      const on = await triggersOf(file);
      if (!pushesMain(on['push']) || Object.hasOwn(PUBLISHERS, file)) continue;
      const { group, 'cancel-in-progress': cancel } = (await readWorkflow(file)).concurrency ?? {};
      expect(text(group), file).toEndWith(
        expr(
          "github.event_name == 'pull_request' && github.run_attempt == 1 && github.ref || github.run_id",
        ),
      );
      // Evaluated whole: a prefix says nothing of what an `||` after it lets through.
      expect(answers(text(cancel), 'pull_request'), file).toEqual([true, false]);
      for (const event of ['push', 'schedule', 'workflow_dispatch'])
        expect(answers(text(cancel), event), `${file} on ${event}`).toEqual([false, false]);
      checked.push(file);
    }
    expect(checked.sort()).toEqual([
      'ci.yml',
      'codeql.yml',
      'tutorial-run.yml',
      'upgrade-fixtures.yml',
      'workflow-lint.yml',
    ]);
  });

  test('every publisher named here is still a workflow pushed on main', async () => {
    for (const file of Object.keys(PUBLISHERS)) {
      expect(files).toContain(file);
      expect(pushesMain((await triggersOf(file))['push'])).toBe(true);
    }
  });

  // Evaluated, never matched: a substring test passed an `if` that named `pull_request` inside a
  // main-ref guard and so skipped every pull request (`scripts/lib/workflow-if.test.ts`).
  test('no ci.yml job a push to main runs is skipped on a pull request', async () => {
    const ci = await readWorkflow('ci.yml');
    const pushMain = { 'github.event_name': 'push', 'github.ref': 'refs/heads/main' };
    const pull = { 'github.event_name': 'pull_request', 'github.ref': 'refs/pull/1/merge' };
    const unreadable: string[] = [];
    const pushOnly: string[] = [];
    for (const [name, job] of Object.entries(ci.jobs ?? {})) {
      const onPush = evaluateIf(text(job.if), pushMain);
      const onPull = evaluateIf(text(job.if), pull);
      if (onPush === undefined || onPull === undefined) unreadable.push(name);
      else if (onPush && !onPull) pushOnly.push(name);
    }
    expect(unreadable, 'extend scripts/lib/workflow-if.ts to read these').toEqual([]);
    expect(pushOnly, 'run it on a pull request too: a check on main alone reddens main').toEqual([
      ...PUSH_QUESTIONS,
    ]);
  });

  test('deploy-proof decides a pull request off its merge commit`s first parent', async () => {
    const proof = jobOf(await readWorkflow('ci.yml'), 'deploy-proof');
    const checkout = (proof.steps ?? []).find((step) => text(step.uses).startsWith('actions/'));
    expect(checkout?.with?.['fetch-depth']).toBe(2);
  });

  // Path-filtered, it ran only when a listed file moved; a change in any other package that alters
  // a printed line a tutorial quotes started nothing, and the health row kept the last green.
  test('tutorial-run has a schedule trigger', async () => {
    const schedule = (await triggersOf('tutorial-run.yml'))['schedule'];
    expect(Array.isArray(schedule) && schedule.length > 0).toBe(true);
    const cron = Array.isArray(schedule) ? text(record(schedule[0])['cron']) : '';
    // Weekly: five fields, a fixed day of week. The health row's staleness bound is eight days.
    expect(cron).toMatch(/^\d+ \d+ \* \* \d$/);
  });

  test('tutorial-run is grouped per ref: main never cancels a pull request`s run', async () => {
    const tutorials = await readWorkflow('tutorial-run.yml');
    expect(tutorials.concurrency?.group).toContain('github.ref');
  });
});
