// The write half of a review-thread sweep: each verdict TSV line posted as a reply on its thread
// and the thread resolved — a HANDOFF replied to and left open — only while the head the files
// were verified on (`# head <sha>`) is the PR's; any trouble stops it and reopens what it closed.

import { quoteArg } from '../packages/cli/src/shell-quote';
import type { Gh } from './lib/gh-graphql';
import { ghRepo } from './lib/gh-graphql';
import type { Finding } from './lib/log';
import type { VerdictLine } from './pr-threads-plan';
import { parseVerdicts, replyBody } from './pr-threads-plan';
import { askPr, ghFailed, HEAD_QUERY, headOf, openThreads } from './pr-threads-read';

export const REPLY_MUTATION =
  'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}';
export const UNRESOLVE_MUTATION =
  'mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{isResolved}}}';
/** GitHub's own record of one thread: a resolve `gh` reported failed may still have landed. */
export const THREAD_STATE_QUERY =
  'query($id:ID!){node(id:$id){... on PullRequestReviewThread{isResolved}}}';
export const RESOLVE_MUTATION =
  'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}';

export interface Resolved {
  readonly pr: number;
  readonly dryRun: boolean;
  readonly resolved: readonly string[];
  /** HANDOFF threads: replied to and left OPEN, so `pr-ready` still counts what is owed. */
  readonly handedOff: readonly string[];
  /**
   * Threads this sweep closed whose resolve could not be verified against the expected head — a
   * moved or unreadable head, or any error — so the sweep reopened them, or failed to: re-verify
   * each, and handle every reopen or ambiguous finding first.
   */
  readonly needsRevalidation: readonly string[];
  /**
   * The thread whose resolve `gh` reported failed or timed out: GitHub may apply it after any one
   * read, so no read verifies it — its finding prints the state check and the reopen to run.
   */
  readonly ambiguous: readonly string[];
  /** Verdicts for a thread not open (resolved, or no such id): a rerun posts nothing twice. */
  readonly skipped: readonly string[];
  readonly findings: readonly Finding[];
}

/** Why a sweep stopped early: a coded fault, and whether the head is known to have moved. */
interface Stop {
  readonly code: string;
  readonly why: string;
  /** The head read when it stopped: `undefined` when unreadable. */
  readonly head: string | undefined;
  readonly at?: string;
  /** The thread whose resolve failed: never verified by a read, see `Resolved.ambiguous`. */
  readonly ambiguous?: string;
}

/**
 * Post and resolve each verdict; nothing is sent when any line is bad or the head the files were
 * verified on is not the PR's. The head is re-read before every mutation. ANY trouble — a gh
 * failure, an unreadable or moved head — stops the sweep, and one reconcile step at the end reads
 * the head and the state of every thread it closed: on trouble, each is reopened. A HANDOFF is
 * posted and left open; a reply still last on its thread is not posted again.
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
    ambiguous: [],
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
      ambiguous: [],
      skipped,
      findings: [],
    };
  const repo = await ghRepo(gh, ghFailed);
  const readHead = async (): Promise<string | undefined> => {
    try {
      return headOf(await askPr(gh, repo, pr, HEAD_QUERY)).toLowerCase();
    } catch {
      return undefined;
    }
  };
  // Every thread a resolve was SENT for, landed or not: `gh` failing says nothing of GitHub.
  const closed: VerdictLine[] = [];
  const handedOff: string[] = [];
  let stop: Stop | undefined;
  let index = 0;
  for (const line of due) {
    stop = await step(gh, line, {
      sha,
      posted: open.get(line.id)?.lastReply === replyBody(line, sha),
      readHead,
      closed,
    });
    if (stop !== undefined) break;
    if (line.verdict === 'HANDOFF') handedOff.push(line.id);
    index += 1;
  }
  const left = due.slice(index + (stop !== undefined && closed.at(-1) === due[index] ? 1 : 0));
  const ending = stop ?? (await headStop(readHead, sha));
  if (ending === undefined)
    return {
      pr,
      dryRun: false,
      resolved: closed.map((line) => line.id),
      handedOff,
      needsRevalidation: [],
      ambiguous: [],
      skipped,
      findings: [],
    };
  const reopened = await reconcile(gh, closed, ending.ambiguous);
  const rerun = `bun run scripts/pr-threads.ts --resolve ${String(pr)} ${files.map((file) => quoteArg(file.path)).join(' ')} --json`;
  return {
    pr,
    dryRun: false,
    resolved: [],
    handedOff,
    needsRevalidation: reopened.unverified,
    ambiguous: ending.ambiguous === undefined ? [] : [ending.ambiguous],
    skipped,
    findings: [
      stopFinding(pr, sha, ending, {
        done: handedOff,
        reopened: reopened.reopened,
        unverified: reopened.unverified.filter((id) => !reopened.reopened.includes(id)),
        left: left.map((line) => line.id),
        rerun,
      }),
      ...reopened.failed,
    ],
  };
}

/** The head at the end of a clean sweep: unchanged is no stop; moved or unreadable is one. */
async function headStop(
  readHead: () => Promise<string | undefined>,
  sha: string,
): Promise<Stop | undefined> {
  const head = await readHead();
  if (head === sha) return undefined;
  return head === undefined
    ? { code: 'X_PR_THREADS_GH_FAILED', why: 'the head could not be read back', head }
    : { code: 'X_PR_THREADS_TSV_INVALID', why: `the head moved to ${head}`, head };
}

/** One verdict: reply unless already last, then resolve unless a HANDOFF; a head check before each. */
async function step(
  gh: Gh,
  line: VerdictLine,
  run: {
    readonly sha: string;
    readonly posted: boolean;
    readonly readHead: () => Promise<string | undefined>;
    readonly closed: VerdictLine[];
  },
): Promise<Stop | undefined> {
  // The head is read again after a failure: a push mid-mutation turns a rerun into a re-verify.
  const fault = async (
    what: string,
    answer: { code: number | null; output: string },
    ambiguous?: string,
  ): Promise<Stop> => ({
    code: 'X_PR_THREADS_GH_FAILED',
    why: `${what} for ${line.id} failed (gh exited ${String(answer.code)}): ${answer.output.slice(0, 200)}`,
    head: await run.readHead(),
    at: line.at,
    ...(ambiguous === undefined ? {} : { ambiguous }),
  });
  if (!run.posted) {
    const moved = await headStop(run.readHead, run.sha);
    if (moved !== undefined) return moved;
    const posted = await mutate(gh, REPLY_MUTATION, {
      id: line.id,
      body: replyBody(line, run.sha),
    });
    if (!posted.ok) return fault('the reply', posted);
  }
  if (line.verdict === 'HANDOFF') return undefined;
  const moved = await headStop(run.readHead, run.sha);
  if (moved !== undefined) return moved;
  run.closed.push(line);
  const resolved = await mutate(gh, RESOLVE_MUTATION, { id: line.id });
  return resolved.ok ? undefined : fault('the resolve', resolved, line.id);
}

/**
 * The one recovery: every thread the sweep sent a resolve for, read back from GitHub and reopened
 * when it says resolved (or cannot say) — a fresh dump reads open threads only, so a thread left
 * closed would never be offered for re-verification. A reopen that fails is a pasteable command;
 * the ambiguous resolve is never verified by the read, so it always gets its own finding.
 */
async function reconcile(
  gh: Gh,
  closed: readonly VerdictLine[],
  ambiguous: string | undefined,
): Promise<{
  readonly reopened: readonly string[];
  readonly unverified: readonly string[];
  readonly failed: readonly Finding[];
}> {
  const reopened: string[] = [];
  const unverified: string[] = [];
  const failed: Finding[] = [];
  for (const line of closed) {
    if (line.id === ambiguous) {
      unverified.push(line.id);
      failed.push({
        code: 'X_PR_THREADS_GH_FAILED',
        cause: `${line.id}'s resolve failed or timed out, so it is ambiguous: GitHub may apply it after any read, and recovery is not complete until it is checked again`,
        fix: `${stateCall(line.id)}   # "isResolved": true → ${reopenCall(line.id)}`,
        at: line.at,
      });
    }
    const state = await gh([
      'api',
      'graphql',
      '-f',
      `query=${THREAD_STATE_QUERY}`,
      '-f',
      `id=${line.id}`,
    ]);
    const open = state.ok && /"isResolved"\s*:\s*false/.test(state.output);
    if (open) continue;
    const answer = await mutate(gh, UNRESOLVE_MUTATION, { id: line.id });
    if (!unverified.includes(line.id)) unverified.push(line.id);
    if (answer.ok) reopened.push(line.id);
    else
      failed.push({
        code: 'X_PR_THREADS_GH_FAILED',
        cause: `${line.id} is still closed: the sweep stopped on trouble and reopening it failed (gh exited ${String(answer.code)}), so it is closed on a resolve nobody verified and a fresh dump would never offer it`,
        fix: reopenCall(line.id),
        at: line.at,
      });
  }
  return { reopened, unverified, failed };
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

/** Why the sweep stopped, what it did, what it reopened, what is left — and the one next step. */
const stopFinding = (
  pr: number,
  sha: string,
  stop: Stop,
  at: {
    readonly done: readonly string[];
    readonly reopened: readonly string[];
    readonly unverified: readonly string[];
    readonly left: readonly string[];
    readonly rerun: string;
  },
): Finding => {
  const n = String(pr);
  const list = (ids: readonly string[]): string => ids.join(', ') || 'none';
  const fix =
    stop.head === undefined
      ? `gh pr view ${n} --json headRefOid --jq .headRefOid   # still ${sha}: ${at.rerun}; moved: ${REVERIFY(n)}`
      : stop.head === sha
        ? `${at.rerun}   # head-checked; a reply is not posted twice while it is still the thread's last comment`
        : REVERIFY(n);
  return {
    code: stop.code,
    cause: `#${n}'s sweep stopped: ${stop.why} — handed off: ${list(at.done)}; reopened for revalidation: ${list(at.reopened)}; left: ${list(at.left)}${at.unverified.length > 0 ? `; recovery is not complete: ${list(at.unverified)} may still be closed, see the findings below` : ''}`,
    fix,
    ...(stop.at === undefined ? {} : { at: stop.at }),
  };
};

/** `THREAD_STATE_QUERY` as a pasteable call: GitHub's `isResolved` for one thread. */
const stateCall = (id: string): string =>
  `gh api graphql -f query=${quoteArg(THREAD_STATE_QUERY)} -f id=${quoteArg(id)}`;

/** `UNRESOLVE_MUTATION` itself as a pasteable call: one constant, so the two never drift. */
const reopenCall = (id: string): string =>
  `gh api graphql -f query=${quoteArg(UNRESOLVE_MUTATION)} -f id=${quoteArg(id)}`;

const mutate = (gh: Gh, query: string, vars: Readonly<Record<string, string>>) =>
  gh([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    ...Object.entries(vars).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
  ]);
