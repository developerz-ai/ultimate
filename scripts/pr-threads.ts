#!/usr/bin/env bun
// A review-thread sweep, both ends: `--dump` writes every unresolved thread of a pull request as
// one markdown file per area (./pr-threads-plan's rules) for one worker each; `--resolve` posts each
// verdict TSV line as a reply on its thread and resolves it — a HANDOFF is replied to and left open.
//
//   bun run scripts/pr-threads.ts --dump <pr> [--out <dir>] [--json]
//   bun run scripts/pr-threads.ts --resolve <pr> <file.tsv>… --sha <pushed head> [--dry-run] [--json]
//
// `--sha` is the PR head your fixes are pushed in: resolve AFTER the push. It is re-read before
// every mutation, and the sweep stops the moment another push moves it.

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
 * name the head swept; `--resolve --sha` later names the head the fixes are pushed in.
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
  /** Verdicts for a thread not open (resolved, or no such id): a rerun posts nothing twice. */
  readonly skipped: readonly string[];
  readonly findings: readonly Finding[];
}

/**
 * Post and resolve each verdict, a failed thread a finding; nothing is sent when any line is bad or
 * `sha` is not the PR head. The head is re-read before every mutation and the sweep stops the
 * moment it moves. A HANDOFF is posted and left open; a reply already last on its thread is not
 * posted again, so a rerun after a failed resolve owes the resolve alone.
 */
export async function resolve(
  gh: Gh,
  pr: number,
  files: readonly { readonly path: string; readonly text: string }[],
  options: { readonly dryRun: boolean; readonly sha?: string },
): Promise<Resolved> {
  const refused = (findings: readonly Finding[]): Resolved => ({
    pr,
    dryRun: options.dryRun,
    resolved: [],
    handedOff: [],
    skipped: [],
    findings,
  });
  const parsed = parseVerdicts(pr, files);
  if (parsed.invalid.length > 0) return refused(parsed.invalid);
  if (options.sha === undefined && !options.dryRun) return refused([shaFinding(pr, undefined, '')]);
  const sweep = await openThreads(gh, pr);
  const sha = options.sha === undefined ? undefined : headNamed(options.sha, sweep.head);
  if (options.sha !== undefined && sha === undefined)
    return refused([shaFinding(pr, options.sha, sweep.head)]);
  const open = new Map(sweep.threads.map((thread) => [thread.id, thread]));
  const due = parsed.lines.filter((line) => open.has(line.id));
  const skipped = parsed.lines.filter((line) => !open.has(line.id)).map((line) => line.id);
  if (options.dryRun || sha === undefined)
    return {
      pr,
      dryRun: true,
      resolved: due.filter((line) => line.verdict !== 'HANDOFF').map((line) => line.id),
      handedOff: due.filter((line) => line.verdict === 'HANDOFF').map((line) => line.id),
      skipped,
      findings: [],
    };
  const repo = await ghRepo(gh, ghFailed);
  const resolved: string[] = [];
  const handedOff: string[] = [];
  const findings: Finding[] = [];
  // Before EACH mutation: a push between two leaves the rest checked against nobody's code.
  const stillHead = async (): Promise<string | undefined> => {
    const now = headOf(await askPr(gh, repo, pr, HEAD_QUERY));
    return now === sha ? undefined : now;
  };
  for (const [index, line] of due.entries()) {
    const posted = open.get(line.id)?.lastReply === replyBody(line, sha);
    const step = await postAndResolve(gh, line, sha, posted, stillHead);
    if (step.moved !== undefined) {
      const done = [...resolved, ...handedOff];
      const left = due.slice(index).map((one) => one.id);
      findings.push(
        movedFinding(pr, sha, step.moved, done, left, step.replied ? line.id : undefined),
      );
      break;
    }
    if (step.failure !== undefined) findings.push(step.failure);
    else (line.verdict === 'HANDOFF' ? handedOff : resolved).push(line.id);
  }
  return { pr, dryRun: false, resolved, handedOff, skipped, findings };
}

/** The full head `sha` names: equal, or a unique prefix of 7+ hex characters (`git log --oneline`). */
const headNamed = (sha: string, head: string): string | undefined =>
  /^[0-9a-f]{7,40}$/i.test(sha) && head.toLowerCase().startsWith(sha.toLowerCase())
    ? head
    : undefined;

const HEAD_FIX = (n: string): string =>
  `gh pr view ${n} --json headRefOid --jq .headRefOid   # push your fixes first, then rerun --resolve with --sha <that head>`;

/** No `--sha`, or one that is not the PR head: the verdicts would land on code nobody named. */
const shaFinding = (pr: number, sha: string | undefined, head: string): Finding => {
  const n = String(pr);
  return {
    code: 'X_CLI_BAD_FLAG',
    cause:
      sha === undefined
        ? '--resolve takes --sha <the PR head your fixes are pushed in>: resolve after the push, or a thread closes on code that does not carry its fix'
        : `--sha ${sha} does not name the head of #${n} (${head}): --sha is the PR head your fixes are pushed in, a full sha or a 7+ character prefix — resolve after the push, or a thread closes on code that does not carry its fix`,
    fix: HEAD_FIX(n),
  };
};

/** A push mid-sweep: what is done stays done; what is left waits for a check against the new head. */
const movedFinding = (
  pr: number,
  sha: string,
  now: string,
  done: readonly string[],
  left: readonly string[],
  replied: string | undefined,
): Finding => ({
  code: 'X_CLI_BAD_FLAG',
  cause: `#${String(pr)}'s head moved from ${sha} to ${now} mid-sweep, so it stopped before the next mutation — done: ${done.join(', ') || 'none'}; left: ${left.join(', ')}${replied === undefined ? '' : ` (${replied} replied, still open)`}. A thread resolved now would close on code nobody checked`,
  fix: HEAD_FIX(String(pr)),
});

const mutate = (gh: Gh, query: string, vars: Readonly<Record<string, string>>) =>
  gh([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    ...Object.entries(vars).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
  ]);

interface Step {
  /** The new head, when a push landed before a mutation: nothing more is sent. */
  readonly moved?: string;
  /** This thread's reply went out before the head moved. */
  readonly replied?: boolean;
  readonly failure?: Finding;
}

async function postAndResolve(
  gh: Gh,
  line: VerdictLine,
  sha: string,
  alreadyPosted: boolean,
  stillHead: () => Promise<string | undefined>,
): Promise<Step> {
  if (!alreadyPosted) {
    const before = await stillHead();
    if (before !== undefined) return { moved: before };
    const posted = await mutate(gh, REPLY_MUTATION, { id: line.id, body: replyBody(line, sha) });
    if (!posted.ok) {
      const cause = `the reply to ${line.id} was not posted (gh exited ${String(posted.code)}): ${posted.output.slice(0, 200)}`;
      return { failure: { ...ghFailed(cause).toFinding(), at: line.at } };
    }
  }
  // A HANDOFF is still owed by its recipient: the thread stays open until a final verdict.
  if (line.verdict === 'HANDOFF') return {};
  const moved = await stillHead();
  if (moved !== undefined) return { moved, replied: true };
  const closed = await mutate(gh, RESOLVE_MUTATION, { id: line.id });
  if (closed.ok) return {};
  // The reply is up: a rerun would post it twice, so the fix is the one call still owed.
  return {
    failure: {
      code: 'X_PR_THREADS_GH_FAILED',
      cause: `the reply to ${line.id} is posted but the thread is still open (gh exited ${String(closed.code)}): ${closed.output.slice(0, 200)}`,
      // RESOLVE_MUTATION, spelt out: a fix splices no value into its command position.
      fix: `gh api graphql -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' -f id=${quoteArg(line.id)}`,
      at: line.at,
    },
  };
}

const USAGE =
  'bun run scripts/pr-threads.ts --dump <pr> --json   # or: --resolve <pr> <file.tsv>… --sha <pushed head> --dry-run --json';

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
    names: ['dump', 'resolve', 'out', 'sha', 'dry-run'],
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
    const sha = flagString(args, 'sha');
    const dryRun = flagBool(args, 'dry-run');
    const result = await resolve(gh, pr, files, { dryRun, ...(sha === undefined ? {} : { sha }) });
    const verb = dryRun ? 'would resolve' : 'resolved';
    report(
      {
        ok: result.findings.length === 0,
        script: SCRIPT,
        summary: `#${String(pr)}: ${verb} ${String(result.resolved.length)}, ${String(result.handedOff.length)} handed off (left open), ${String(result.skipped.length)} not open, ${String(result.findings.length)} failed`,
        findings: result.findings,
        data: result,
      },
      args.json,
    );
  }
}
