#!/usr/bin/env bun
// A review-thread sweep, both ends: `--dump` writes every unresolved thread of a pull request as
// one markdown file per area (./pr-threads-plan's rules) for one worker each; `--resolve` posts each
// verdict TSV line as a reply on its thread and resolves it. GraphQL through an injectable `gh`.
//
//   bun run scripts/pr-threads.ts --dump <pr> [--out <dir>] [--json]
//   bun run scripts/pr-threads.ts --resolve <pr> <file.tsv>… [--sha <sha>] [--dry-run] [--json]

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
reviewThreads(first:${PAGE},after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:1){nodes{body author{login}}}}}
}}}`;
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

/** Every unresolved thread on the pull request, every page read; a page with no cursor is refused. */
export async function openThreads(gh: Gh, pr: number): Promise<ReviewThread[]> {
  const { owner, name } = await ghRepo(gh, ghFailed);
  // `-f`, never `-F`: a cursor is a string, and `-F` reads a leading `@` as a file.
  const read = (after?: string): Promise<unknown> =>
    ghJson(
      gh,
      [
        'api',
        'graphql',
        '-f',
        `query=${THREADS_QUERY}`,
        '-F',
        `owner=${owner}`,
        '-F',
        `name=${name}`,
        '-F',
        `number=${String(pr)}`,
        ...(after === undefined ? [] : ['-f', `after=${after}`]),
      ],
      ghFailed,
    );
  const paging: Paging = {
    at: ['data', 'repository', 'pullRequest', 'reviewThreads'],
    direction: 'forward',
    what: 'threads',
    subject: `#${String(pr)}`,
    fail: ghFailed,
  };
  const first = await read();
  const pages = [pageOf(first, paging).nodes, ...(await pagesAfter(first, paging, read))];
  return pages.flat().flatMap((node): ReviewThread[] => {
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
      },
    ];
  });
}

export interface Dumped {
  readonly pr: number;
  readonly out: string;
  readonly threads: number;
  readonly areas: readonly {
    readonly area: string;
    readonly file: string;
    readonly count: number;
  }[];
}

/** One `<area>.md` per area under `out`, plus `threads.json`: the whole read, for any re-split. */
export async function dump(gh: Gh, pr: number, out: string): Promise<Dumped> {
  const threads = await openThreads(gh, pr);
  const areas: { area: string; file: string; count: number }[] = [];
  for (const [area, group] of groupByArea(threads)) {
    const file = `${out}/${area}.md`;
    await Bun.write(file, areaMarkdown(pr, area, group));
    areas.push({ area, file, count: group.length });
  }
  await Bun.write(`${out}/threads.json`, `${JSON.stringify(threads, null, 2)}\n`);
  return { pr, out, threads: threads.length, areas };
}

export interface Resolved {
  readonly pr: number;
  readonly dryRun: boolean;
  readonly resolved: readonly string[];
  /** Verdicts for a thread not open (resolved, or no such id): a rerun posts nothing twice. */
  readonly skipped: readonly string[];
  readonly findings: readonly Finding[];
}

/** Post and resolve each verdict, a failed thread a finding; nothing is sent when any line is bad. */
export async function resolve(
  gh: Gh,
  pr: number,
  files: readonly { readonly path: string; readonly text: string }[],
  options: { readonly dryRun: boolean; readonly sha?: string },
): Promise<Resolved> {
  const parsed = parseVerdicts(files);
  if (parsed.invalid.length > 0)
    return { pr, dryRun: options.dryRun, resolved: [], skipped: [], findings: parsed.invalid };
  const open = new Set((await openThreads(gh, pr)).map((thread) => thread.id));
  const due = parsed.lines.filter((line) => open.has(line.id));
  const skipped = parsed.lines.filter((line) => !open.has(line.id)).map((line) => line.id);
  if (options.dryRun)
    return { pr, dryRun: true, resolved: due.map((line) => line.id), skipped, findings: [] };
  const resolved: string[] = [];
  const findings: Finding[] = [];
  for (const line of due) {
    const failure = await postAndResolve(gh, line, options.sha);
    if (failure === undefined) resolved.push(line.id);
    else findings.push(failure);
  }
  return { pr, dryRun: false, resolved, skipped, findings };
}

const mutate = (gh: Gh, query: string, vars: Readonly<Record<string, string>>) =>
  gh([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    ...Object.entries(vars).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
  ]);

async function postAndResolve(
  gh: Gh,
  line: VerdictLine,
  sha: string | undefined,
): Promise<Finding | undefined> {
  const posted = await mutate(gh, REPLY_MUTATION, { id: line.id, body: replyBody(line, sha) });
  if (!posted.ok) {
    const cause = `the reply to ${line.id} was not posted (gh exited ${String(posted.code)}): ${posted.output.slice(0, 200)}`;
    return { ...ghFailed(cause).toFinding(), at: line.at };
  }
  const closed = await mutate(gh, RESOLVE_MUTATION, { id: line.id });
  if (closed.ok) return undefined;
  // The reply is up: a rerun would post it twice, so the fix is the one call still owed.
  return {
    code: 'X_PR_THREADS_GH_FAILED',
    cause: `the reply to ${line.id} is posted but the thread is still open (gh exited ${String(closed.code)}): ${closed.output.slice(0, 200)}`,
    // RESOLVE_MUTATION, spelt out: a fix splices no value into its command position.
    fix: `gh api graphql -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}' -f id=${quoteArg(line.id)}`,
    at: line.at,
  };
}

const USAGE =
  'bun run scripts/pr-threads.ts --dump <pr> --json   # or: --resolve <pr> <file.tsv>… --dry-run --json';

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
        summary: `#${String(pr)}: ${verb} ${String(result.resolved.length)}, ${String(result.skipped.length)} not open, ${String(result.findings.length)} failed`,
        findings: result.findings,
        data: result,
      },
      args.json,
    );
  }
}
