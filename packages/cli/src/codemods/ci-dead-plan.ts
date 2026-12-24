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
const CONDITION = /^ {4}if: [^\n]*\n/m;

export const codemod: Codemod = {
  id: 'ci-dead-plan',
  since: '33.2.0',
  summary: `${CI_WORKFLOW_PATH}: the verdict job runs, and is red, when the plan job failed; skipped, GitHub counted it as passed`,
  async run(app) {
    const text = await app.read(CI_WORKFLOW_PATH);
    if (text === undefined) return NOTHING;
    let unread = false;
    const next = text.replace(JOBS, (job) => {
      const condition = CONDITION.exec(job)?.[0];
      if (!job.includes('verify merge') || condition?.includes(PASSED) !== true) return job;
      // With no status function GitHub adds `success()`, which skips the job whatever this says.
      if (!/(?:!cancelled|always)\(\)/.test(condition) || condition.includes('||')) {
        unread = true;
        return job;
      }
      return job.replace(
        condition,
        () => `${DEAD_PLAN_NOTE}${condition.replace(PASSED, () => NOT_SKIPPED)}`,
      );
    });
    if (unread) {
      const reason = `the job that merges the gate's parts is skipped when the plan job fails, and GitHub counts a skipped required check as passed; its condition is the app's own, so write it by hand: if: \${{ !cancelled() && ${NOT_SKIPPED} }}`;
      return { changed: [], skipped: [{ path: CI_WORKFLOW_PATH, reason }] };
    }
    if (next === text) return NOTHING;
    await app.write(CI_WORKFLOW_PATH, next);
    return { changed: [CI_WORKFLOW_PATH], skipped: [] };
  },
};
