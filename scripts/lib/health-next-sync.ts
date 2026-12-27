// A green next-sync report can mean a blocked merge was reported, not that next was pushed.
// Read the actual merge input and block from the report job name, not the queued run's revision.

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
  green:
    'next contains the actual merge input of the newest next-sync run (not merely its recorded main revision)',
  stale: 'no next-sync run in eight days: the weekly schedule stopped',
  restart: `gh workflow enable next-sync.yml && ${RETRY}`,
  red: (run) => ({
    reason: `the newest next-sync run ended ${run.conclusion}: inspect the run and its tracking issue for the blocked merge or failed job`,
    fix: ISSUE,
  }),
});

const evidenceArgs = (id: string) => ['run', 'view', id, '--json', 'jobs'];
export const NEXT_SYNC_COMMAND = `${RUN_COMMAND}; gh ${evidenceArgs('<run-id>').join(' ')}; ${compareCommand('<merge-sha>')}`;

export interface NextSyncRead extends ScheduledRead {
  readonly aheadBy?: number;
  readonly mergeSha?: string;
  readonly blocked?: string;
  readonly legacyReport?: true;
}

const recordedSha = (run: Pick<RunRow, 'status' | 'headBranch' | 'headSha'>): string | undefined =>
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
  const sha = run?.conclusion === 'success' ? recordedSha(run) : undefined;
  if (sha === undefined) return { runs };

  if (!Number.isSafeInteger(run?.id) || (run?.id ?? 0) <= 0) return { runs };
  const evidence = await ghRunner(evidenceArgs(String(run?.id)), root).catch(() => undefined);
  const doc = evidence?.ok ? jsonDocument(evidence.output) : undefined;
  const jobs =
    doc !== null && typeof doc === 'object' && 'jobs' in doc && Array.isArray(doc.jobs)
      ? doc.jobs
      : [];
  const names = jobs.flatMap((job: unknown) =>
    job !== null && typeof job === 'object' && 'name' in job && typeof job.name === 'string'
      ? [job.name]
      : [],
  );
  if (names.length !== jobs.length) return { runs };
  const reports = names.filter(
    (name) => name === 'report' || name.startsWith('next-sync evidence'),
  );
  if (reports.length !== 1) return { runs };
  if (reports[0] === 'report') return { runs, legacyReport: true };
  const match = /^next-sync evidence main=([0-9a-f]{40}) blocked=(none|conflict|workflows)$/.exec(
    reports[0] ?? '',
  );
  const mergeSha = match?.[1];
  const blocked = match?.[2];
  if (mergeSha === undefined || blocked === undefined) return { runs };

  const comparison = await ghRunner(
    ['api', comparePath(mergeSha), '--jq', COUNT_QUERY],
    root,
  ).catch(() => undefined);
  const output = comparison?.ok === true ? comparison.output.trim() : '';
  return {
    runs,
    mergeSha,
    blocked,
    ...(/^(0|[1-9][0-9]*)$/.test(output) ? { aheadBy: Number(output) } : {}),
  };
}

export function judgeNextSync(read: NextSyncRead, nowMs: number): RowVerdict | Finding {
  const verdict = NEXT_SYNC.judge(read, nowMs);
  if (!('verdict' in verdict)) return unreadable(RUN_COMMAND, 'gh printed no readable run list');
  if (verdict.verdict !== 'healthy') return verdict;

  const sha = recordedSha(verdict);
  if (sha === undefined) {
    return unreadable(RUN_COMMAND, 'no full head SHA from a completed main run');
  }
  if (read.legacyReport) {
    return {
      ...verdict,
      verdict: 'unverdicted',
      reason: 'the newest next-sync run predates merge evidence; start a fresh run on main',
      fix: RETRY,
    };
  }
  const { aheadBy, mergeSha, blocked } = read;
  if (
    !FULL_SHA.test(mergeSha ?? '') ||
    !['none', 'conflict', 'workflows'].includes(blocked ?? '')
  ) {
    return unreadable(
      'gh run view <run-id> --json jobs',
      'no unique actual merge input and block status',
    );
  }
  if (blocked !== 'none')
    return {
      ...verdict,
      verdict: 'unhealthy',
      reason: `next-sync reported a ${blocked} block for actual merge input ${mergeSha}; the run recorded main revision ${sha}`,
      fix: ISSUE,
    };
  if (aheadBy === undefined || !Number.isSafeInteger(aheadBy) || aheadBy < 0) {
    return unreadable(compareCommand(mergeSha ?? ''), 'gh returned no valid ahead_by count');
  }
  if (aheadBy === 0) return verdict;
  return {
    ...verdict,
    verdict: 'unhealthy',
    reason: `next is missing ${aheadBy} commit(s) from actual merge input ${mergeSha} (run recorded main revision ${sha}), despite a green next-sync run`,
    fix: `${ISSUE} # resolve the conflict or workflow-file refusal in the tracking issue before: ${RETRY}`,
  };
}
