// A green next-sync report can mean a blocked merge was reported, not that next was pushed.
// Verify the revision the run tested, so a closed issue or a newer main tip cannot decide health.

import { jsonDocument, narrowRuns, type RunRow } from './health-narrow';
import type { RowVerdict } from './health-rule';
import type { GhRunner, ScheduledRead } from './health-scheduled';
import { scheduledRow } from './health-scheduled';
import type { Finding } from './log';

/** The one issue the workflow files and keeps, found by its exact title (`next-sync.yml`). */
const ISSUE = `gh issue list --state open --search 'next-sync: main is not merged into next in:title'`;
const RETRY = 'gh workflow run next-sync.yml --ref main';
const FULL_SHA = /^[0-9a-f]{40}$/;
const RUN_ARGS = [
  'run',
  'list',
  '--workflow',
  'next-sync.yml',
  '--branch',
  'main',
  '--limit',
  '1',
  '--json',
  'databaseId,event,status,conclusion,headBranch,headSha,displayTitle,url,createdAt',
] as const;
const RUN_COMMAND = `gh ${RUN_ARGS.join(' ')}`;
const comparePath = (sha: string): string => `repos/{owner}/{repo}/compare/next...${sha}`;
const COUNT_QUERY = '.ahead_by';
const compareCommand = (sha: string): string => `gh api '${comparePath(sha)}' --jq ${COUNT_QUERY}`;

const NEXT_SYNC = scheduledRow({
  row: 'next-sync',
  workflow: 'next-sync.yml',
  // A week and a day: the cron fires Sundays at 04:41 UTC, and GitHub stops a schedule on its own.
  staleMs: 8 * 24 * 60 * 60 * 1000,
  noun: 'next-sync run',
  green: 'next contains the main revision tested by the newest next-sync run',
  stale: 'no next-sync run in eight days: the weekly schedule stopped',
  restart: `gh workflow enable next-sync.yml && ${RETRY}`,
  red: (run) => ({
    reason: `the newest next-sync run ended ${run.conclusion}: inspect the run and its tracking issue for the blocked merge or failed job`,
    fix: ISSUE,
  }),
});

export const NEXT_SYNC_COMMAND = `${RUN_COMMAND}; ${compareCommand('<run-sha>')}`;

export interface NextSyncRead extends ScheduledRead {
  readonly aheadBy?: number;
}

const testedSha = (run: Pick<RunRow, 'status' | 'headBranch' | 'headSha'>): string | undefined =>
  run.status === 'completed' && run.headBranch === 'main' && FULL_SHA.test(run.headSha ?? '')
    ? run.headSha
    : undefined;

const unreadable = (command: string, reason: string): Finding => ({
  code: 'X_HEALTH_ROW_UNREADABLE',
  cause: `the next-sync row could not be read: ${command}: ${reason}`,
  fix: 'bun run scripts/health.ts --json',
  at: 'scripts/health.ts',
});

export async function nextSyncReader(root: string, ghRunner: GhRunner): Promise<NextSyncRead> {
  const result = await ghRunner(RUN_ARGS, root);
  const runs = result.ok ? jsonDocument(result.output) : undefined;
  const run = narrowRuns(runs)[0];
  const sha = run?.conclusion === 'success' ? testedSha(run) : undefined;
  if (sha === undefined) return { runs };

  const comparison = await ghRunner(['api', comparePath(sha), '--jq', COUNT_QUERY], root).catch(
    () => undefined,
  );
  const output = comparison?.ok === true ? comparison.output.trim() : '';
  return /^(0|[1-9][0-9]*)$/.test(output) ? { runs, aheadBy: Number(output) } : { runs };
}

export function judgeNextSync(read: NextSyncRead, nowMs: number): RowVerdict | Finding {
  const verdict = NEXT_SYNC.judge(read, nowMs);
  if (!('verdict' in verdict)) return unreadable(RUN_COMMAND, 'gh printed no readable run list');
  if (verdict.verdict !== 'healthy') return verdict;

  const sha = testedSha(verdict);
  if (sha === undefined) {
    return unreadable(RUN_COMMAND, 'no full head SHA from a completed main run');
  }
  const { aheadBy } = read;
  if (aheadBy === undefined || !Number.isSafeInteger(aheadBy) || aheadBy < 0) {
    return unreadable(compareCommand(sha), 'gh returned no valid ahead_by count');
  }
  if (aheadBy === 0) return verdict;
  return {
    ...verdict,
    verdict: 'unhealthy',
    reason: `next is missing ${aheadBy} commit(s) from the tested main revision ${sha}, despite a green next-sync run`,
    fix: RETRY,
  };
}
