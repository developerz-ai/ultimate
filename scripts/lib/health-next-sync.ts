// The next-sync row's spec: whether the newest weekly `next-sync.yml` run (`main` merged into
// `next`, pushed and gated) ended green, and whether the blocked-week issue is still open. The
// report step files that issue and exits green (it is a required check), so the issue, not the run
// conclusion, is what says a week was blocked. A `next` behind a fix ships the major without it.

import { jsonDocument } from './health-narrow';
import type { GhRunner } from './health-readers';
import type { RowVerdict } from './health-rule';
import type { ScheduledRead } from './health-scheduled';
import { scheduledRow } from './health-scheduled';
import type { Finding } from './log';

/** The one issue the workflow files and keeps, found by its exact title (`next-sync.yml`). */
const TITLE = 'next-sync: main is not merged into next';
const ISSUE_LIMIT = 100;
// Search for candidates with one shell word; only the exact title below decides the verdict.
const ISSUE_ARGS = [
  'issue',
  'list',
  '--state',
  'open',
  '--author',
  'app/github-actions',
  '--search',
  'next-sync',
  '--limit',
  String(ISSUE_LIMIT),
  '--json',
  'number,title',
] as const;
const ISSUE = `gh ${ISSUE_ARGS.join(' ')}`;

const NEXT_SYNC = scheduledRow({
  row: 'next-sync',
  workflow: 'next-sync.yml',
  // A week and a day: the cron fires Mondays at 04:41 UTC, and GitHub stops a schedule on its own.
  staleMs: 8 * 24 * 60 * 60 * 1000,
  noun: 'next-sync run',
  green: 'this week main merged cleanly into next',
  stale: 'no next-sync run in eight days: the weekly schedule stopped',
  restart: 'gh workflow enable next-sync.yml && gh workflow run next-sync.yml --ref main',
  red: (run) => ({
    reason: `the newest next-sync run ended ${run.conclusion}: main is not merged into next (a conflict, or a workflow file the job token cannot push); the open issue names the merge to run`,
    fix: ISSUE,
  }),
});

/** The scheduled run list plus the open tracking issue that outlives a green-but-blocked run. */
export type NextSyncRead = ScheduledRead & { readonly issue?: unknown };

/** Both queries, in the order the reader spawns them; the refusal quotes exactly this. */
export const NEXT_SYNC_COMMAND = `${NEXT_SYNC.command}; ${ISSUE}`;

/** Malformed search results cannot establish whether the exact tracking issue exists. */
const isIssueList = (value: unknown): value is readonly { number: number; title: string }[] =>
  Array.isArray(value) &&
  value.every(
    (one) =>
      typeof one === 'object' &&
      one !== null &&
      typeof (one as { number?: unknown }).number === 'number' &&
      typeof (one as { title?: unknown }).title === 'string',
  );

/** Read the scheduled run and the open tracking issue with the same gh seam. */
export const nextSyncReader = async (root: string, ghRunner: GhRunner): Promise<NextSyncRead> => {
  const runs = (await NEXT_SYNC.reader(root, ghRunner)).runs;
  const answer = await ghRunner(ISSUE_ARGS, root);
  // The shared `--json` parse: a gh refusal or junk output is no verdict, never a clean week.
  return { runs, issue: answer.ok ? jsonDocument(answer.output) : undefined };
};

/** An unreadable issue list is a re-run, never an invented clean week. */
const unread = (reason: string) => ({
  row: 'next-sync' as const,
  verdict: 'unverdicted' as const,
  reason,
  fix: ISSUE,
});

/**
 * The scheduled judge first: it owns staleness, no-run and genuine red-run verdicts. A green run
 * used to end the row healthy; now a green run with an open tracking issue must stay unhealthy. A
 * missing or malformed issue list is unverdicted (re-run), never an invented healthy week.
 */
export const judgeNextSync = (read: NextSyncRead, nowMs: number): RowVerdict | Finding => {
  const verdict = NEXT_SYNC.judge(read, nowMs);
  if (verdict === undefined || 'code' in verdict || verdict.verdict !== 'healthy') return verdict;
  if (!isIssueList(read.issue)) {
    return unread(
      `the newest next-sync run is green but the open tracking issue list could not be read (${ISSUE}); re-run before calling this week clean`,
    );
  }
  if (read.issue.some((issue) => issue.title === TITLE)) {
    return {
      row: 'next-sync',
      verdict: 'unhealthy',
      reason: `the next-sync report succeeded, but the merge is still blocked: ${ISSUE} names the open tracking issue; close it after resolving the merge`,
      fix: ISSUE,
    };
  }
  if (read.issue.length >= ISSUE_LIMIT) {
    return unread(
      `the next-sync issue search reached its limit of ${ISSUE_LIMIT} without an exact match; more results may hold the tracking issue`,
    );
  }
  return verdict;
};
