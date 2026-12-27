// `x ci tested`'s predicate: was THIS push's tree already proved green by the pull request run that
// merged it? Pure over four injected GitHub reads, so every condition is a unit test; `ghTestedReads`
// is the one `gh api` binding. Any doubt answers `tested: false`, which runs everything.

import { renderFixShellArg, renderThrowable } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { GhHost } from './gh';
import { GhFailedError, ghJson } from './gh';
import type { GhRepo } from './gh-target';

/** Why the answer is what it is: `tested` when every condition held, else the first that did not. */
export const TESTED_CONDITIONS = [
  'tested',
  'subject',
  'merged',
  'fork',
  // What the run says it tested was not read whole.
  'record',
  'tree',
  'base',
  'run',
  'stale',
  'api',
  // No commit to ask about: no `GITHUB_SHA`, and `git rev-parse HEAD` named none.
  'sha',
] as const;

export type TestedCondition = (typeof TESTED_CONDITIONS)[number];

export interface TestedCommit {
  /** The whole message's first line. */
  readonly subject: string;
  readonly tree: string;
  /** Its first parent: what the branch was before a merge. */
  readonly parent: string | null;
}

export interface TestedPull {
  readonly merged: boolean;
  readonly mergeCommitSha: string | null;
  readonly headSha: string;
  /** `owner/name` of the head's repository; `null` when that repository is gone. */
  readonly headRepo: string | null;
}

export interface TestedRun {
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headRepo: string | null;
  /** When the run last changed, which for a completed run is when it concluded. */
  readonly completedAt: string;
}

/**
 * The artifact a workflow names after the tree its run tested. A pull request's run checks out the
 * MERGE of the head into the base of that moment, and once the pull request is merged GitHub names
 * that commit nowhere, so only the run itself can say it. `<tree>` alone is a run of everything;
 * `<tree>-on-<base tree>` is one that chose its jobs by what changed between the two.
 */
export const TESTED_TREE_ARTIFACT = 'tested-tree-';
const RECORD = /^([0-9a-f]{40,64})(?:-on-([0-9a-f]{40,64}))?$/;

export interface RecordedTree {
  readonly tree: string;
  /** The tree the run was given `tree` as a change of. Absent: it asked for no diff. */
  readonly base?: string;
}

/** What one run recorded, and whether all of it was read. */
export interface RecordedTrees {
  readonly trees: readonly RecordedTree[];
  readonly complete: boolean;
}

/** An artifact list read down to the trees it names. One that cannot be read leaves it incomplete. */
export function recordedTrees(listed: {
  readonly total: number;
  readonly names: readonly string[];
}): RecordedTrees {
  const records = listed.names
    .filter((name) => name.startsWith(TESTED_TREE_ARTIFACT))
    .map((name) => RECORD.exec(name.slice(TESTED_TREE_ARTIFACT.length)));
  return {
    trees: records.flatMap((record) => {
      const [, tree, base] = record ?? [];
      return tree === undefined ? [] : [{ tree, ...(base === undefined ? {} : { base }) }];
    }),
    complete: listed.total <= listed.names.length && !records.includes(null),
  };
}

/** The questions the predicate asks GitHub, injected. */
export interface CiTestedReads {
  readonly commit: (sha: string) => Promise<TestedCommit>;
  readonly pull: (number: number) => Promise<TestedPull>;
  /** The workflow's runs on one head commit, any event. */
  readonly runs: (headSha: string) => Promise<readonly TestedRun[]>;
  readonly trees: (run: number) => Promise<RecordedTrees>;
}

export interface CiTestedAnswer {
  readonly tested: boolean;
  readonly condition: TestedCondition;
  readonly pr?: number;
  readonly run?: number;
  /** Only for `api`: the refusal, rendered. */
  readonly detail?: string;
}

/**
 * `(#N)` as the subject's LAST characters, which is how GitHub's squash and merge-commit subjects
 * end. Mid-subject, or on a body line, it is a reference to a PR, never the PR that merged it.
 */
export function mergedPullOf(subject: string): number | undefined {
  const match = /\(#(\d+)\)$/.exec(subject);
  return match === null || subject.includes('\n') ? undefined : Number(match[1]);
}

/**
 * Did that run test `pushed`? What it recorded decides, also against a head whose tree is the pushed
 * one: the base of that run may have held a change main has reverted since. A run that recorded
 * nothing (a workflow without the artifact) is read by its head, as every run was before.
 */
const testedTree = (pushed: string, head: string, { trees }: RecordedTrees): boolean =>
  trees.length > 0 ? trees.every(({ tree }) => tree === pushed) : head === pushed;

/**
 * Did that run see the change this push makes? A run that skips by its diff (a page moves no line of
 * source, so no package is measured) proved the tree as a change of ITS base: with code there that
 * main has taken back since, this push changes more than the run ever looked at.
 */
const testedChange = async (
  pushed: TestedCommit,
  { trees }: RecordedTrees,
  commit: CiTestedReads['commit'],
): Promise<boolean> => {
  const bases = trees.flatMap(({ base }) => (base === undefined ? [] : [base]));
  if (bases.length === 0) return true;
  if (pushed.parent === null) return false;
  const { tree } = await commit(pushed.parent);
  return bases.every((base) => base === tree);
};

export async function ciTested(input: {
  readonly sha: string;
  readonly repo: string;
  readonly maxAgeMs: number;
  readonly now: number;
  readonly reads: CiTestedReads;
}): Promise<CiTestedAnswer> {
  const { sha, repo, reads } = input;
  let pr: number | undefined;
  try {
    const pushed = await reads.commit(sha);
    pr = mergedPullOf(pushed.subject);
    if (pr === undefined) return { tested: false, condition: 'subject' };
    const pull = await reads.pull(pr);
    if (!pull.merged || pull.mergeCommitSha !== sha)
      return { tested: false, condition: 'merged', pr };
    // A fork's workflow file is the fork's to write: its green says nothing this repository trusts.
    if (pull.headRepo !== repo) return { tested: false, condition: 'fork', pr };
    // A run whose every job was skipped judged nothing: `x new`'s ci.yml skips the pull_request run of
    // a same-repository branch, which its push run already gates, and that run is often the newest.
    const own = (await reads.runs(pull.headSha)).filter(
      (run) => run.headRepo === repo && run.conclusion !== 'skipped',
    );
    // The newest run decides: a red run after a green one on the same head is the later verdict.
    const newest = [...own].sort((a, b) => b.id - a.id)[0];
    if (newest === undefined) return { tested: false, condition: 'run', pr };
    if (newest.status !== 'completed' || newest.conclusion !== 'success') {
      return { tested: false, condition: 'run', pr, run: newest.id };
    }
    const age = input.now - Date.parse(newest.completedAt);
    if (!(age >= 0 && age <= input.maxAgeMs)) {
      return { tested: false, condition: 'stale', pr, run: newest.id };
    }
    const head = await reads.commit(pull.headSha);
    const recorded = await reads.trees(newest.id);
    // A list cut short proves nothing: what was not read may name another tree.
    if (!recorded.complete) return { tested: false, condition: 'record', pr, run: newest.id };
    if (!testedTree(pushed.tree, head.tree, recorded)) {
      return { tested: false, condition: 'tree', pr, run: newest.id };
    }
    if (!(await testedChange(pushed, recorded, reads.commit))) {
      return { tested: false, condition: 'base', pr, run: newest.id };
    }
    return { tested: true, condition: 'tested', pr, run: newest.id };
  } catch (error) {
    // Any read that did not answer widens the gate: a full run costs minutes, a wrong skip ships.
    return {
      tested: false,
      condition: 'api',
      ...(pr === undefined ? {} : { pr }),
      detail: renderThrowable(error),
    };
  }
}

const COMMIT = t.object({ subject: t.string, tree: t.string, parent: t.nullable(t.string) });
const PULL = t.object({
  merged: t.boolean,
  mergeCommitSha: t.nullable(t.string),
  headSha: t.string,
  headRepo: t.nullable(t.string),
});
const RUNS = t.array(
  t.object({
    id: t.number,
    status: t.string,
    conclusion: t.nullable(t.string),
    headRepo: t.nullable(t.string),
    completedAt: t.string,
  }),
);

const ARTIFACTS = t.object({ total: t.number, names: t.array(t.string) });

/** One `gh` call's deadline: six calls stay well inside the `tested` job's five minutes. */
export const TESTED_CALL_TIMEOUT_MS = 30_000;

const killHard = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone between the deadline and the signal.
  }
};

/**
 * `host`, with every call killed past `ms`: a stalled `gh api` must answer `tested: false` (the
 * caller's `api` doubt), never hold the job until its `timeout-minutes` turns it red. The refusal
 * is `X_GH_COMMAND_FAILED` — a call that did not answer is one more non-zero `gh`.
 */
export function withDeadline(
  host: GhHost,
  ms: number,
  kill: (pid: number) => void = killHard,
): GhHost {
  return {
    cwd: host.cwd,
    runner: (command, options) =>
      new Promise((resolve, reject) => {
        let pid: number | undefined;
        const timer = setTimeout(() => {
          if (pid !== undefined) kill(pid);
          reject(
            new GhFailedError({
              label: command.slice(0, 3).join(' '),
              code: -1,
              detail: `did not answer within ${ms} ms and was killed`,
              fix: 'x ci tested --json',
            }),
          );
        }, ms);
        host
          .runner(command, {
            ...options,
            onSpawn: (spawned) => {
              pid = spawned;
              options.onSpawn?.(spawned);
            },
          })
          .then(
            (result) => {
              clearTimeout(timer);
              resolve(result);
            },
            (error: unknown) => {
              clearTimeout(timer);
              reject(error);
            },
          );
      }),
  };
}

/** The reads, through `gh api`: `--jq` projects each answer to exactly the fields above. */
export function ghTestedReads(host: GhHost, repo: GhRepo, workflow: string): CiTestedReads {
  const api = `repos/${repo.slug}`;
  const fix = `x ci tested --repo ${renderFixShellArg(repo.slug, '<owner/name>')} --json`;
  return {
    commit: (sha) =>
      ghJson(
        host,
        [
          'api',
          `${api}/commits/${sha}`,
          '--jq',
          '{subject: (.commit.message | split("\\n")[0]), tree: .commit.tree.sha, parent: .parents[0].sha}',
        ],
        COMMIT,
        { label: `gh api commits/${sha}`, fix },
      ),
    pull: (number) =>
      ghJson(
        host,
        [
          'api',
          `${api}/pulls/${number}`,
          '--jq',
          '{merged, mergeCommitSha: .merge_commit_sha, headSha: .head.sha, headRepo: .head.repo.full_name}',
        ],
        PULL,
        { label: `gh api pulls/${number}`, fix },
      ),
    runs: (headSha) =>
      ghJson(
        host,
        [
          'api',
          '-X',
          'GET',
          `${api}/actions/workflows/${workflow}/runs`,
          '-f',
          `head_sha=${headSha}`,
          '-f',
          'per_page=50',
          '--jq',
          '[.workflow_runs[] | {id, status, conclusion, headRepo: .head_repository.full_name, completedAt: .updated_at}]',
        ],
        RUNS,
        { label: `gh api ${workflow} runs`, fix },
      ),
    trees: async (run) =>
      recordedTrees(
        await ghJson(
          host,
          [
            'api',
            '-X',
            'GET',
            `${api}/actions/runs/${run}/artifacts`,
            '-f',
            'per_page=100',
            '--jq',
            '{total: .total_count, names: [.artifacts[].name]}',
          ],
          ARTIFACTS,
          { label: `gh api runs/${run}/artifacts`, fix },
        ),
      ),
  };
}
