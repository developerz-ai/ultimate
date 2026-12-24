// 33.2.0: a plan job that died no longer passes the gate. `x new`'s verdict job ran only after a
// plan that succeeded, so a red one SKIPPED it, and GitHub counts a skipped required check as
// passed. It now runs on every ending but a skipped plan, and with no part to merge it is red.

import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import type { Codemod, CodemodResult } from './codemod';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const PASSED = "needs.plan.result == 'success'";
const NOT_SKIPPED = "needs.plan.result != 'skipped'";

export const DEAD_PLAN_NOTE = `    # GitHub reports a skipped required check as passed, so a plan that died runs this job, which is
    # red with no part to merge. A skipped plan is the duplicate run: the push gates that same tree.
`;

/** Each job of the workflow: its two-space key, then everything up to the next one. */
const JOBS = /^ {2}[A-Za-z_][\w-]*:[ \t]*\n(?:(?: {3,}[^\n]*)?\n)*/gm;
/** The command itself, never a comment that names it. */
const MERGES = /^[^#\n]*verify merge/m;
const CONDITION = /^ {4}if: [^\n]*\n/m;
const NEEDS = /^ {4}needs:/m;
/** A verdict that asks another job to have passed, in any spelling: that job red, it is skipped. */
const ASKS_A_PASS = /\bneeds\.[\w-]+\.result\s*==\s*'success'/;
/** With no status function GitHub adds `success()`, which skips the job whatever the rest says. */
const RUNS_AFTER_FAILURE = /(?:!cancelled|always)\(\)/;

export const codemod: Codemod = {
  id: 'ci-dead-plan',
  // Repaired since 33.2.0, which said nothing of what it left: an app on it runs this again.
  since: '33.3.0',
  summary: `${CI_WORKFLOW_PATH}: the verdict job runs, and is red, when the plan job failed; skipped, GitHub counted it as passed`,
  async run(app) {
    const text = await app.read(CI_WORKFLOW_PATH);
    if (text === undefined) return NOTHING;
    let read = false;
    let unread = false;
    const next = text.replace(JOBS, (job) => {
      if (!MERGES.test(job)) return job;
      read = true;
      const condition = CONDITION.exec(job)?.[0] ?? '';
      const runs = RUNS_AFTER_FAILURE.test(condition);
      // No other job's end decides it, or it runs after any of them already.
      if (!ASKS_A_PASS.test(condition) && (runs || !NEEDS.test(job))) return job;
      if (!runs || condition.includes('||') || !condition.includes(PASSED)) {
        unread = true;
        return job;
      }
      return job.replace(
        condition,
        () => `${DEAD_PLAN_NOTE}${condition.replace(PASSED, () => NOT_SKIPPED)}`,
      );
    });
    // Merged in a job this could not find (another indentation, one line): nothing is known of it.
    const hidden = !read && MERGES.test(text);
    if (unread || hidden) {
      const reason = `the job that merges the gate's parts ${hidden ? 'is laid out in a way this does not read, and it may be' : 'is'} skipped when the plan job fails, and GitHub counts a skipped required check as passed; its condition is the app's own, so write it by hand: if: \${{ !cancelled() && ${NOT_SKIPPED} }}`;
      return { changed: [], skipped: [{ path: CI_WORKFLOW_PATH, reason }] };
    }
    if (next === text) return NOTHING;
    await app.write(CI_WORKFLOW_PATH, next);
    return { changed: [CI_WORKFLOW_PATH], skipped: [] };
  },
};
