// The write half of a review-thread sweep: each verdict TSV line posted as a reply on its thread
// and the thread resolved — a HANDOFF replied to and left open — only while the head the files
// were verified on (`# head <sha>`) is the PR's, re-read around every mutation.

import { quoteArg } from '../packages/cli/src/shell-quote';
import type { Gh } from './lib/gh-graphql';
import { ghRepo } from './lib/gh-graphql';
import type { Finding } from './lib/log';
import { ScriptError } from './lib/script-error';
import type { VerdictLine } from './pr-threads-plan';
import { parseVerdicts, replyBody } from './pr-threads-plan';
import { askPr, ghFailed, HEAD_QUERY, headOf, openThreads } from './pr-threads-read';

export const REPLY_MUTATION =
  'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}';
export const UNRESOLVE_MUTATION =
  'mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{isResolved}}}';
export const RESOLVE_MUTATION =
  'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}';

export interface Resolved {
  readonly pr: number;
  readonly dryRun: boolean;
  readonly resolved: readonly string[];
  /** HANDOFF threads: replied to and left OPEN, so `pr-ready` still counts what is owed. */
  readonly handedOff: readonly string[];
  /** Resolved while a push landed: closed on code nobody checked, so re-verify on the new head. */
  readonly needsRevalidation: readonly string[];
  /** Verdicts for a thread not open (resolved, or no such id): a rerun posts nothing twice. */
  readonly skipped: readonly string[];
  readonly findings: readonly Finding[];
}

/**
 * Post and resolve each verdict, a failed thread a finding; nothing is sent when any line is bad or
 * the head the files were verified on is not the PR's. The head is re-read before every mutation
 * and after every resolve; the sweep stops the moment it moves. A HANDOFF is posted and left open;
 * a reply already last on its thread is not posted again, so a rerun owes the resolve alone.
 */
export async function resolve(
  gh: Gh,
  pr: number,
  files: readonly { readonly path: string; readonly text: string }[],
  options: { readonly dryRun: boolean },
): Promise<Resolved> {
  const refused = (findings: readonly Finding[]): Resolved => ({
    pr,
    dryRun: options.dryRun,
    resolved: [],
    handedOff: [],
    needsRevalidation: [],
    skipped: [],
    findings,
  });
  const parsed = parseVerdicts(pr, files);
  if (parsed.invalid.length > 0 || parsed.head === undefined) return refused(parsed.invalid);
  const sha = parsed.head;
  const sweep = await openThreads(gh, pr);
  if (sweep.head.toLowerCase() !== sha) return refused([staleFinding(pr, sha, sweep.head)]);
  const open = new Map(sweep.threads.map((thread) => [thread.id, thread]));
  const due = parsed.lines.filter((line) => open.has(line.id));
  const skipped = parsed.lines.filter((line) => !open.has(line.id)).map((line) => line.id);
  if (options.dryRun)
    return {
      pr,
      dryRun: true,
      resolved: due.filter((line) => line.verdict !== 'HANDOFF').map((line) => line.id),
      handedOff: due.filter((line) => line.verdict === 'HANDOFF').map((line) => line.id),
      needsRevalidation: [],
      skipped,
      findings: [],
    };
  const repo = await ghRepo(gh, ghFailed);
  const resolved: string[] = [];
  const handedOff: string[] = [];
  const needsRevalidation: string[] = [];
  const findings: Finding[] = [];
  // Around EACH mutation: a push between two leaves the rest checked against nobody's code.
  const stillHead = async (): Promise<string | undefined> => {
    const now = headOf(await askPr(gh, repo, pr, HEAD_QUERY)).toLowerCase();
    return now === sha ? undefined : now;
  };
  const rerunArgs = `${String(pr)} ${files.map((file) => quoteArg(file.path)).join(' ')}`;
  for (const [index, line] of due.entries()) {
    const posted = open.get(line.id)?.lastReply === replyBody(line, sha);
    const step = await postAndResolve(gh, line, { sha, posted, stillHead, rerunArgs });
    if (step.moved !== undefined || step.unverified !== undefined) {
      if (step.closed === true) needsRevalidation.push(line.id);
      const done = [...resolved, ...handedOff];
      const left = due.slice(index + (step.closed === true ? 1 : 0)).map((one) => one.id);
      const at = { done, left, line: line.id, step };
      findings.push(
        step.unverified === undefined
          ? movedFinding(pr, sha, step.moved ?? '', at)
          : unverifiedFinding(pr, sha, step.unverified, { ...at, rerunArgs }),
      );
      if (step.reopenFailure !== undefined) findings.push(step.reopenFailure);
      break;
    }
    if (step.failure !== undefined) findings.push(step.failure);
    else (line.verdict === 'HANDOFF' ? handedOff : resolved).push(line.id);
  }
  return { pr, dryRun: false, resolved, handedOff, needsRevalidation, skipped, findings };
}

/** Re-verify on the new head: a fresh dump and fresh verdicts, never the old ones rebound to it. */
const REVERIFY = (n: string): string =>
  `bun run scripts/pr-threads.ts --dump ${n} --json   # re-verify each fix on the new head, then write fresh verdict TSVs opening with its # head line`;

/** The files were verified on one head and the PR is at another: their fixes may not be in it. */
const staleFinding = (pr: number, sha: string, head: string): Finding => ({
  code: 'X_PR_THREADS_TSV_INVALID',
  cause: `the verdicts were verified on ${sha} but #${String(pr)}'s head is ${head}: a push since may have undone a fix, so nothing is resolved against it`,
  fix: REVERIFY(String(pr)),
});

/** A push mid-sweep: what is done stays done; what is left waits for verification on the new head. */
const movedFinding = (
  pr: number,
  sha: string,
  now: string,
  at: {
    readonly done: readonly string[];
    readonly left: readonly string[];
    readonly line: string;
    readonly step: Step;
  },
): Finding => {
  const state =
    at.step.closed === true
      ? `; ${at.line} closed as the head moved — ${at.step.reopenFailure === undefined ? 'reopened, ' : 'still closed (the reopen failed), '}needs revalidation`
      : at.step.replied === true
        ? ` (${at.line} replied, still open)`
        : '';
  return {
    code: 'X_PR_THREADS_TSV_INVALID',
    cause: `#${String(pr)}'s head moved from ${sha} to ${now} mid-sweep, so it stopped — done: ${at.done.join(', ') || 'none'}; left: ${at.left.join(', ') || 'none'}${state}. A thread resolved now would close on code nobody checked`,
    fix: REVERIFY(String(pr)),
  };
};

/** `UNRESOLVE_MUTATION` as a pasteable call: a fix splices no value into its command position. */
const reopenCall = (id: string): string =>
  `gh api graphql -f query='mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' -f id=${quoteArg(id)}`;

/** A resolve that landed with the head unreadable after it: whether a push slipped in is unknown. */
const unverifiedFinding = (
  pr: number,
  sha: string,
  why: string,
  at: {
    readonly done: readonly string[];
    readonly left: readonly string[];
    readonly line: string;
    readonly rerunArgs: string;
  },
): Finding => {
  const n = String(pr);
  return {
    code: 'X_PR_THREADS_GH_FAILED',
    cause: `${at.line} was resolved but #${n}'s head could not be read back after it (${why}), so whether a push landed meanwhile is unverified; the sweep stopped — done: ${at.done.join(', ') || 'none'}; left: ${at.left.join(', ') || 'none'}`,
    fix: `gh pr view ${n} --json headRefOid --jq .headRefOid   # still ${sha}: bun run scripts/pr-threads.ts --resolve ${at.rerunArgs} --json; moved: ${reopenCall(at.line)}, then re-verify on the new head`,
  };
};

const mutate = (gh: Gh, query: string, vars: Readonly<Record<string, string>>) =>
  gh([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    ...Object.entries(vars).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
  ]);

interface Step {
  /** The new head, when a push landed around a mutation: nothing more is sent. */
  readonly moved?: string;
  /** This thread's reply went out before the head moved. */
  readonly replied?: boolean;
  /** This thread's resolve went through, and the head had moved — or was unreadable — after. */
  readonly closed?: boolean;
  /** Closed as the head moved, and reopening it failed: the call that reopens it, spelt out. */
  readonly reopenFailure?: Finding;
  /** Closed, and the head could not be read back after: why. */
  readonly unverified?: string;
  readonly failure?: Finding;
}

async function postAndResolve(
  gh: Gh,
  line: VerdictLine,
  run: {
    readonly sha: string;
    readonly posted: boolean;
    readonly stillHead: () => Promise<string | undefined>;
    /** `--resolve`'s arguments again: the PR number and the verdict files, quoted. */
    readonly rerunArgs: string;
  },
): Promise<Step> {
  if (!run.posted) {
    const before = await run.stillHead();
    if (before !== undefined) return { moved: before };
    const body = replyBody(line, run.sha);
    const posted = await mutate(gh, REPLY_MUTATION, { id: line.id, body });
    if (!posted.ok) {
      const cause = `the reply to ${line.id} was not posted (gh exited ${String(posted.code)}): ${posted.output.slice(0, 200)}`;
      return { failure: { ...ghFailed(cause).toFinding(), at: line.at } };
    }
  }
  // A HANDOFF is still owed by its recipient: the thread stays open until a final verdict — and its
  // reply is checked against the head after it lands, as a resolve is.
  if (line.verdict === 'HANDOFF') {
    const after = run.posted ? undefined : await run.stillHead();
    return after === undefined ? {} : { moved: after, replied: true };
  }
  const moved = await run.stillHead();
  if (moved !== undefined) return { moved, replied: true };
  const closed = await mutate(gh, RESOLVE_MUTATION, { id: line.id });
  if (closed.ok) {
    let after: string | undefined;
    try {
      after = await run.stillHead();
    } catch (error) {
      const why = error instanceof ScriptError ? error.cause : 'gh answered no head';
      return { closed: true, unverified: why };
    }
    if (after === undefined) return {};
    // A push that landed while GitHub applied the resolve: closed on code nobody checked. Reopened,
    // since a fresh dump reads open threads only and would never offer it for re-verification.
    const reopened = await mutate(gh, UNRESOLVE_MUTATION, { id: line.id });
    if (reopened.ok) return { moved: after, closed: true };
    return {
      moved: after,
      closed: true,
      reopenFailure: {
        code: 'X_PR_THREADS_GH_FAILED',
        cause: `${line.id} was resolved as the head moved to ${after}, and reopening it failed (gh exited ${String(reopened.code)}): ${reopened.output.slice(0, 200)} — it is still closed, on code nobody checked`,
        fix: `${reopenCall(line.id)}   # then re-verify it on the new head with the rest`,
        at: line.at,
      },
    };
  }
  return {
    failure: {
      code: 'X_PR_THREADS_GH_FAILED',
      cause: `the reply to ${line.id} is posted but the thread is still open (gh exited ${String(closed.code)}): ${closed.output.slice(0, 200)}`,
      // The head-checked sweep again, never a bare resolve: it skips the reply already posted.
      fix: `bun run scripts/pr-threads.ts --resolve ${run.rerunArgs} --json   # head-checked; the reply is not posted twice while it is still the thread's last comment`,
      at: line.at,
    },
  };
}
