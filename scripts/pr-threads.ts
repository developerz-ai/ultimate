#!/usr/bin/env bun
// A review-thread sweep, both ends: `--dump` writes every unresolved thread of a pull request as
// one markdown file per area (./pr-threads-plan's rules) for one worker each; `--resolve` posts each
// verdict TSV line as a reply on its thread and resolves it — a HANDOFF is replied to and left open.
//
//   bun run scripts/pr-threads.ts --dump <pr> [--out <dir>] [--json]
//   bun run scripts/pr-threads.ts --resolve <pr> <file.tsv>… [--dry-run] [--json]
//
// Each verdict TSV opens with `# head <sha>`: the pushed head its fixes were verified on. It is
// resolved only while that is the PR's head — re-read before and after every mutation — and no
// flag rebinds it: a push means re-verifying on the new head.

import { quoteArg } from '../packages/cli/src/shell-quote';
import { flagBool, flagString, parseScriptArgs } from './lib/args';
import type { Gh, Paging } from './lib/gh-graphql';
import { field, ghJson, ghRepo, list, PAGE, pageOf, pagesAfter, text } from './lib/gh-graphql';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import type { ReviewThread, VerdictLine } from './pr-threads-plan';
import { areaMarkdown, groupByArea, parseVerdicts, replyBody } from './pr-threads-plan';

const SCRIPT = 'pr-threads';

export type { Gh } from './lib/gh-graphql';

export const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
headRefOid
reviewThreads(first:${PAGE},after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:1){nodes{body author{login}}} latest:comments(last:1){nodes{body}}}}
}}}`;
export const HEAD_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid}}}';
export const REPLY_MUTATION =
  'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}';
export const RESOLVE_MUTATION =
  'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}';

const ghFailed = (cause: string): ScriptError =>
  new ScriptError({
    code: 'X_PR_THREADS_GH_FAILED',
    cause,
    fix: 'gh auth status   # then rerun the same bun run scripts/pr-threads.ts command',
  });

export interface Sweep {
  /** The head commit the threads were read at: the code every verdict is decided against. */
  readonly head: string;
  readonly threads: readonly ReviewThread[];
}

type Repo = { readonly owner: string; readonly name: string };

/**
 * One query about the pull request. `-f`, never `-F`, for every string: `-F` reads a leading `@`
 * as a file and types `true` as a boolean, so a repository named `true` failed the `String!`
 * variable. `-F` for the number only.
 */
const askPr = (gh: Gh, repo: Repo, pr: number, query: string, ...more: string[]) =>
  ghJson(
    gh,
    [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-f',
      `owner=${repo.owner}`,
      '-f',
      `name=${repo.name}`,
      '-F',
      `number=${String(pr)}`,
      ...more,
    ],
    ghFailed,
  );

const headOf = (answer: unknown): string =>
  text(field(answer, 'data', 'repository', 'pullRequest', 'headRefOid'));

/**
 * Every unresolved thread on the pull request, every page read; a page with no cursor is refused,
 * and so is a page read at another head: a push mid-read leaves no one revision the threads are of.
 */
export async function openThreads(gh: Gh, pr: number): Promise<Sweep> {
  const repo = await ghRepo(gh, ghFailed);
  const first = await askPr(gh, repo, pr, THREADS_QUERY);
  const head = headOf(first);
  const read = async (after?: string): Promise<unknown> => {
    const answer = await askPr(
      gh,
      repo,
      pr,
      THREADS_QUERY,
      ...(after === undefined ? [] : ['-f', `after=${after}`]),
    );
    const moved = headOf(answer);
    if (moved !== head)
      throw ghFailed(
        `#${String(pr)}'s head moved from ${head} to ${moved} while its threads were read: the pages describe two revisions`,
      );
    return answer;
  };
  const paging: Paging = {
    at: ['data', 'repository', 'pullRequest', 'reviewThreads'],
    direction: 'forward',
    what: 'threads',
    subject: `#${String(pr)}`,
    fail: ghFailed,
  };
  const pages = [pageOf(first, paging).nodes, ...(await pagesAfter(first, paging, read))];
  const threads = pages.flat().flatMap((node): ReviewThread[] => {
    if (field(node, 'isResolved') === true) return [];
    const comment = list(field(node, 'comments', 'nodes'))[0];
    const line = field(node, 'line');
    return [
      {
        id: text(field(node, 'id')),
        path: text(field(node, 'path')),
        line: typeof line === 'number' ? line : undefined,
        body: text(field(comment, 'body')),
        author: text(field(comment, 'author', 'login')),
        lastReply: text(field(list(field(node, 'latest', 'nodes'))[0], 'body')),
      },
    ];
  });
  return { head, threads };
}

export interface Dumped {
  readonly pr: number;
  readonly head: string;
  readonly out: string;
  readonly threads: number;
  readonly areas: readonly {
    readonly area: string;
    readonly file: string;
    readonly count: number;
  }[];
}

/**
 * One `<area>.md` per area under `out`, plus `threads.json`: the whole read, for any re-split. Both
 * name the head swept; a verdict TSV's `# head` line later names the head its fixes were verified on.
 */
export async function dump(gh: Gh, pr: number, out: string): Promise<Dumped> {
  const { head, threads } = await openThreads(gh, pr);
  const areas: { area: string; file: string; count: number }[] = [];
  for (const [area, group] of groupByArea(threads)) {
    const file = `${out}/${area}.md`;
    await Bun.write(file, areaMarkdown(pr, area, head, group));
    areas.push({ area, file, count: group.length });
  }
  await Bun.write(`${out}/threads.json`, `${JSON.stringify({ pr, head, threads }, null, 2)}\n`);
  return { pr, head, out, threads: threads.length, areas };
}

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
    if (step.moved !== undefined) {
      if (step.closed === true) needsRevalidation.push(line.id);
      const done = [...resolved, ...handedOff];
      const left = due.slice(index + (step.closed === true ? 1 : 0)).map((one) => one.id);
      findings.push(movedFinding(pr, sha, step.moved, { done, left, line: line.id, step }));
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
      ? `; ${at.line} closed as the head moved — needs revalidation`
      : at.step.replied === true
        ? ` (${at.line} replied, still open)`
        : '';
  return {
    code: 'X_PR_THREADS_TSV_INVALID',
    cause: `#${String(pr)}'s head moved from ${sha} to ${now} mid-sweep, so it stopped — done: ${at.done.join(', ') || 'none'}; left: ${at.left.join(', ') || 'none'}${state}. A thread resolved now would close on code nobody checked`,
    fix: REVERIFY(String(pr)),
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
  /** This thread's resolve went through, and the head had moved when it was re-read after. */
  readonly closed?: boolean;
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
  // A HANDOFF is still owed by its recipient: the thread stays open until a final verdict.
  if (line.verdict === 'HANDOFF') return {};
  const moved = await run.stillHead();
  if (moved !== undefined) return { moved, replied: true };
  const closed = await mutate(gh, RESOLVE_MUTATION, { id: line.id });
  if (closed.ok) {
    // A push that landed while GitHub applied the resolve: closed on code nobody checked.
    const after = await run.stillHead();
    return after === undefined ? {} : { moved: after, closed: true };
  }
  return {
    failure: {
      code: 'X_PR_THREADS_GH_FAILED',
      cause: `the reply to ${line.id} is posted but the thread is still open (gh exited ${String(closed.code)}): ${closed.output.slice(0, 200)}`,
      // The head-checked sweep again, never a bare resolve: it skips the reply already posted.
      fix: `bun run scripts/pr-threads.ts --resolve ${run.rerunArgs} --json   # head-checked; the reply already posted is not posted twice`,
      at: line.at,
    },
  };
}

const USAGE =
  'bun run scripts/pr-threads.ts --dump <pr> --json   # or: --resolve <pr> <file.tsv>… --dry-run --json   # each TSV opens with # head <verified sha>';

const refuse = (cause: string): ScriptError =>
  new ScriptError({ code: 'X_CLI_BAD_FLAG', cause, fix: USAGE });

const prNumber = (value: string | undefined, flag: string): number => {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0)
    throw refuse(`--${flag} takes a pull request number, got ${value ?? 'none'}`);
  return number;
};

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['dump', 'resolve', 'out', 'dry-run'],
    refuse: (unknown) =>
      refuse(`unknown flag(s): ${unknown.map((flag) => `--${flag}`).join(', ')}`),
  });
  const root = repoRoot();
  const gh: Gh = (words) => run(['gh', ...words], { cwd: root });
  const dumpPr = flagString(args, 'dump');
  const resolvePr = flagString(args, 'resolve');
  if ((dumpPr === undefined) === (resolvePr === undefined))
    throw refuse('pr-threads takes exactly one of --dump <pr> and --resolve <pr>');
  if (dumpPr !== undefined) {
    const pr = prNumber(dumpPr, 'dump');
    const out = flagString(args, 'out') ?? `${root}/node_modules/.cache/pr-threads/${String(pr)}`;
    const result = await dump(gh, pr, out);
    report(
      {
        ok: true,
        script: SCRIPT,
        summary: `#${String(pr)}: ${String(result.threads)} open thread(s) in ${String(result.areas.length)} area file(s) under ${out}`,
        lines: result.areas.map((one) => `${one.area}: ${String(one.count)} — ${one.file}`),
        data: result,
      },
      args.json,
    );
  } else {
    const pr = prNumber(resolvePr, 'resolve');
    if (args.positionals.length === 0) throw refuse('--resolve takes one or more verdict TSVs');
    const files: { path: string; text: string }[] = [];
    for (const path of args.positionals) {
      const file = Bun.file(path);
      if (!(await file.exists()))
        throw new ScriptError({
          code: 'X_PR_THREADS_TSV_INVALID',
          cause: `${path} does not exist, so none of its verdicts can be posted`,
          fix: `ls ${quoteArg(path.replace(/[^/]*$/, '') || '.')}   # then rerun with the TSVs that are there`,
        });
      files.push({ path, text: await file.text() });
    }
    const dryRun = flagBool(args, 'dry-run');
    const result = await resolve(gh, pr, files, { dryRun });
    const verb = dryRun ? 'would resolve' : 'resolved';
    report(
      {
        ok: result.findings.length === 0,
        script: SCRIPT,
        summary: `#${String(pr)}: ${verb} ${String(result.resolved.length)}, ${String(result.handedOff.length)} handed off (left open), ${String(result.needsRevalidation.length)} need revalidation, ${String(result.skipped.length)} not open, ${String(result.findings.length)} failed`,
        findings: result.findings,
        data: result,
      },
      args.json,
    );
  }
}
