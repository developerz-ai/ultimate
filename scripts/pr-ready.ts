#!/usr/bin/env bun
// The one merge-readiness question for a pull request, in one call: CI on the head commit finished
// and green, every review bot's verdict in for that commit and none asking for changes, no inline
// thread left open. One GraphQL read through `gh`; the verdict is ./pr-ready-verdict's.
//
//   bun run scripts/pr-ready.ts <number> [--without-review] [--json]

import { flagBool, parseScriptArgs } from './lib/args';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import type { RunResult } from './lib/run';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import type { PrCheck, PrReview, PrSnapshot, PrThread } from './pr-ready-verdict';
import { prVerdict } from './pr-ready-verdict';

const SCRIPT = 'pr-ready';
/** One page of each list; checks and threads past it are refused rather than judged on a partial read. */
const PAGE = 100;
/**
 * Reviews are read back to the first, a page at a time: every inline reply posts its own review, so
 * a busy PR passes one page, and a bot's earlier CHANGES_REQUESTED must still be seen. Past this
 * many pages the PR is judged by hand.
 */
const MAX_REVIEW_PAGES = 50;

const REVIEW_NODES =
  'pageInfo{hasPreviousPage startCursor} nodes{state author{login __typename} commit{oid}}';

export const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
number state isDraft mergeable headRefOid
commits(last:1){nodes{commit{statusCheckRollup{contexts(first:${PAGE}){totalCount nodes{__typename ...on CheckRun{name status conclusion} ...on StatusContext{context state}}}}}}}
reviews(last:${PAGE}){${REVIEW_NODES}}
reviewThreads(first:${PAGE}){totalCount nodes{isResolved path line comments(last:1){nodes{author{login __typename}}}}}
}}}`;

/** The page of reviews before `$before`, the oldest last read. */
export const REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviews(last:${PAGE},before:$before){${REVIEW_NODES}}
}}}`;

const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (at, key) => (typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined),
    value,
  );
/** A status context's states that are not yet a result. */
const UNREPORTED: ReadonlySet<string> = new Set(['PENDING', 'EXPECTED']);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const unreadable = (cause: string): ScriptError =>
  new ScriptError({
    code: 'X_PR_READ_FAILED',
    cause,
    fix: 'gh auth status   # then: bun run scripts/pr-ready.ts <number> --json',
  });

/**
 * One page of reviews and the cursor of the page before it, `undefined` at the first. A page that
 * says there is more and names no cursor is refused: judging the rest unread is the #1765 failure.
 */
export function reviewPage(answer: unknown): {
  readonly nodes: readonly unknown[];
  readonly before: string | undefined;
} {
  const reviews = field(answer, 'data', 'repository', 'pullRequest', 'reviews');
  const nodes = list(field(reviews, 'nodes'));
  if (field(reviews, 'pageInfo', 'hasPreviousPage') !== true) return { nodes, before: undefined };
  const before = text(field(reviews, 'pageInfo', 'startCursor'));
  if (before === '')
    throw unreadable('a page of reviews says older ones exist and names no cursor to read them by');
  return { nodes, before };
}

/**
 * gh's GraphQL answer as a snapshot; anything not shaped like one is refused, never read as green.
 * `earlier` is the reviews older than the answer's own page, oldest first (`prReady` reads them).
 */
export function readSnapshot(answer: unknown, earlier: readonly unknown[] = []): PrSnapshot {
  const pr = field(answer, 'data', 'repository', 'pullRequest');
  const number = field(pr, 'number');
  const head = text(field(pr, 'headRefOid'));
  if (typeof number !== 'number' || head === '') {
    throw unreadable('the GraphQL answer carried no pull request — wrong number, or no access');
  }
  const rollup = field(list(field(pr, 'commits', 'nodes'))[0], 'commit', 'statusCheckRollup');
  const contexts = field(rollup, 'contexts');
  const threads = field(pr, 'reviewThreads');
  for (const [what, page] of [
    ['checks', contexts],
    ['threads', threads],
  ] as const) {
    const total = field(page, 'totalCount');
    if (typeof total === 'number' && total > PAGE) {
      throw unreadable(
        `#${String(number)} has ${String(total)} ${what}, over the ${String(PAGE)} one read sees — judge it by hand`,
      );
    }
  }
  const checks = list(field(contexts, 'nodes')).map(
    (node): PrCheck =>
      field(node, '__typename') === 'StatusContext'
        ? {
            name: text(field(node, 'context')),
            // EXPECTED is a required status nobody has reported yet: unfinished, never a failure.
            status: UNREPORTED.has(text(field(node, 'state'))) ? 'PENDING' : 'COMPLETED',
            conclusion: text(field(node, 'state')),
          }
        : {
            name: text(field(node, 'name')),
            status: text(field(node, 'status')),
            conclusion: text(field(node, 'conclusion')),
          },
  );
  const reviews = [...earlier, ...list(field(pr, 'reviews', 'nodes'))].map(
    (node): PrReview => ({
      login: text(field(node, 'author', 'login')),
      bot: field(node, 'author', '__typename') === 'Bot',
      state: text(field(node, 'state')),
      commit: text(field(node, 'commit', 'oid')) || undefined,
    }),
  );
  const openThreads = list(field(threads, 'nodes'))
    .filter((node) => field(node, 'isResolved') !== true)
    .map((node): PrThread => {
      const line = field(node, 'line');
      const last = list(field(node, 'comments', 'nodes')).at(-1);
      return {
        path: text(field(node, 'path')),
        line: typeof line === 'number' ? line : undefined,
        lastByBot: field(last, 'author', '__typename') === 'Bot',
      };
    });
  return {
    number,
    state: text(field(pr, 'state')),
    isDraft: field(pr, 'isDraft') === true,
    mergeable: text(field(pr, 'mergeable')),
    head,
    checks,
    reviews,
    openThreads,
  };
}

export type Gh = (args: readonly string[]) => Promise<RunResult>;

const ghJson = async (gh: Gh, args: readonly string[]): Promise<unknown> => {
  const ran = await gh(args);
  if (!ran.ok)
    throw unreadable(`gh ${args[0] ?? ''} exited ${String(ran.code)}: ${ran.output.slice(0, 300)}`);
  // `run` joins stderr after stdout, and gh answers compact JSON on one line when piped.
  const line = ran.output.split('\n').find((candidate) => candidate.startsWith('{')) ?? '';
  try {
    return JSON.parse(line);
  } catch {
    throw unreadable(`gh ${args[0] ?? ''} answered something that is not JSON`);
  }
};

export async function prReady(
  number: number,
  options: { readonly withoutReview: boolean },
  gh: Gh,
): Promise<{ readonly snapshot: PrSnapshot; readonly findings: Finding[] }> {
  const repo = text(
    field(await ghJson(gh, ['repo', 'view', '--json', 'nameWithOwner']), 'nameWithOwner'),
  );
  const [owner, name] = repo.split('/');
  if (owner === undefined || name === undefined)
    throw unreadable(`gh named no repository (${repo})`);
  const graphql = (query: string, ...more: string[]): Promise<unknown> =>
    ghJson(gh, [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${String(number)}`,
      ...more,
    ]);
  const answer = await graphql(PR_QUERY);
  const earlier: unknown[] = [];
  let page = reviewPage(answer);
  for (let read = 1; page.before !== undefined; read += 1) {
    if (read >= MAX_REVIEW_PAGES) {
      throw unreadable(
        `#${String(number)} has more than ${String(MAX_REVIEW_PAGES * PAGE)} reviews — judge it by hand`,
      );
    }
    // `-f`, never `-F`: a cursor is a string, and `-F` would read a leading `@` as a file.
    page = reviewPage(await graphql(REVIEWS_QUERY, '-f', `before=${page.before}`));
    earlier.unshift(...page.nodes);
  }
  const snapshot = readSnapshot(answer, earlier);
  return { snapshot, findings: prVerdict(snapshot, options) };
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['without-review'],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `unknown flag(s): ${unknown.map((flag) => `--${flag}`).join(', ')} — pr-ready takes --without-review and --json`,
        fix: 'bun run scripts/pr-ready.ts <number> --json',
      }),
  });
  const number = Number(args.positionals[0]);
  if (!Number.isInteger(number) || number <= 0) {
    throw new ScriptError({
      code: 'X_CLI_BAD_FLAG',
      cause: `pr-ready takes one pull request number, got ${args.positionals[0] ?? 'none'}`,
      fix: 'bun run scripts/pr-ready.ts "$(gh pr view --json number --jq .number)" --json',
    });
  }
  const root = repoRoot();
  const { snapshot, findings } = await prReady(
    number,
    { withoutReview: flagBool(args, 'without-review') },
    (words) => run(['gh', ...words], { cwd: root }),
  );
  const ok = findings.length === 0;
  report(
    {
      ok,
      script: SCRIPT,
      summary: ok
        ? `#${String(number)} ready to merge: ${String(snapshot.checks.length)} check(s) green on ${snapshot.head.slice(0, 8)}, review verdicts in, 0 open threads`
        : `#${String(number)} not ready: ${String(findings.length)} finding(s)`,
      findings,
      data: snapshot,
    },
    args.json,
  );
}
