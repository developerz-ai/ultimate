#!/usr/bin/env bun
// The one merge-readiness question for a pull request, in one call: CI on the head commit finished
// and green with every required check reported, every review bot's approval in for that commit and
// none asking for changes, no inline thread left open, and what a person wrote last named as read.
// GraphQL plus the base's rulesets through `gh`; the verdict is ./pr-ready-verdict's.
//
//   bun run scripts/pr-ready.ts <number> [--without-review] [--read <id>] [--json]

import { flagBool, flagString, parseScriptArgs } from './lib/args';
import type { Gh, Paging } from './lib/gh-graphql';
import { field, ghJson, ghRepo, list, PAGE, pagesAfter, text } from './lib/gh-graphql';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import type { CommentOptions } from './pr-ready-comment';
import { COMMENT_NODES, newestByPerson, readTheComment, SAID } from './pr-ready-comment';
import type { PrCheck, PrReview, PrSnapshot, PrThread } from './pr-ready-verdict';
import { prVerdict, readySummary } from './pr-ready-verdict';

const SCRIPT = 'pr-ready';
/**
 * Reviews are read back to the first and threads forward to the last, a page at a time
 * (./lib/gh-graphql's cap): every inline reply posts its own review, so a busy PR passes one page
 * of either (#1782: 156 threads), and a bot's earlier CHANGES_REQUESTED or a late open thread must
 * still be seen. Checks past one page are refused rather than judged on a partial read.
 */
const REVIEW_NODES = `pageInfo{hasPreviousPage startCursor} nodes{state submittedAt commit{oid} ${SAID}}`;
const THREAD_NODES = `totalCount pageInfo{hasNextPage endCursor} nodes{isResolved path line opened:comments(first:1){nodes{${SAID}}} comments(last:1){nodes{author{login __typename}}}}`;

export const PR_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
number state isDraft mergeable headRefOid baseRefName
baseRef{branchProtectionRule{requiredStatusCheckContexts}}
commits(last:1){nodes{commit{statusCheckRollup{contexts(first:${PAGE}){totalCount nodes{__typename ...on CheckRun{name status conclusion} ...on StatusContext{context state}}}}}}}
reviews(last:${PAGE}){${REVIEW_NODES}}
reviewThreads(first:${PAGE}){${THREAD_NODES}}
comments(last:${PAGE}){${COMMENT_NODES}}
}}}`;

/** The page of reviews before `$before`, the oldest last read. */
export const REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviews(last:${PAGE},before:$before){${REVIEW_NODES}}
}}}`;

/** The page of threads after `$after`, the newest last read. */
export const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){
reviewThreads(first:${PAGE},after:$after){${THREAD_NODES}}
}}}`;

/** The page of comments before `$before`, the oldest last read. */
export const COMMENTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$before:String!){repository(owner:$owner,name:$name){pullRequest(number:$number){
comments(last:${PAGE},before:$before){${COMMENT_NODES}}
}}}`;

/** A status context's states that are not yet a result. */
const UNREPORTED: ReadonlySet<string> = new Set(['PENDING', 'EXPECTED']);
const unreadable = (cause: string): ScriptError =>
  new ScriptError({
    code: 'X_PR_READ_FAILED',
    cause,
    fix: 'gh auth status   # then: bun run scripts/pr-ready.ts <number> --json',
  });

export type { Gh } from './lib/gh-graphql';

/** How each list pages: threads forwards from the oldest, the others backwards from the newest. */
const paging = (key: 'reviews' | 'reviewThreads' | 'comments', number: number): Paging => ({
  at: ['data', 'repository', 'pullRequest', key],
  direction: key === 'reviewThreads' ? 'forward' : 'backward',
  what: key === 'reviewThreads' ? 'threads' : key,
  subject: `#${String(number)}`,
  fail: unreadable,
});

/**
 * gh's GraphQL answer as a snapshot; anything not shaped like one is refused, never read as green.
 * `earlier` is the reviews older than the answer's own page, oldest first, `later` the threads
 * after its own page, in order, and `before` the comments older than its own (`prReady` reads all).
 */
export function readSnapshot(
  answer: unknown,
  earlier: readonly unknown[] = [],
  later: readonly unknown[] = [],
  before: readonly unknown[] = [],
): PrSnapshot {
  const pr = field(answer, 'data', 'repository', 'pullRequest');
  const number = field(pr, 'number');
  const head = text(field(pr, 'headRefOid'));
  if (typeof number !== 'number' || head === '') {
    throw unreadable('the GraphQL answer carried no pull request — wrong number, or no access');
  }
  const rollup = field(list(field(pr, 'commits', 'nodes'))[0], 'commit', 'statusCheckRollup');
  const contexts = field(rollup, 'contexts');
  const checksTotal = field(contexts, 'totalCount');
  if (typeof checksTotal === 'number' && checksTotal > PAGE) {
    throw unreadable(
      `#${String(number)} has ${String(checksTotal)} checks, over the ${String(PAGE)} one read sees — judge it by hand`,
    );
  }
  const threads = [...list(field(pr, 'reviewThreads', 'nodes')), ...later];
  // Every page read and still short of the count: a list that ended early is not every thread.
  const threadsTotal = field(pr, 'reviewThreads', 'totalCount');
  if (typeof threadsTotal === 'number' && threadsTotal > threads.length) {
    throw unreadable(
      `#${String(number)} has ${String(threadsTotal)} threads and the pages held ${String(threads.length)} — judge it by hand`,
    );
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
  const reviewNodes = [...earlier, ...list(field(pr, 'reviews', 'nodes'))];
  const reviews = reviewNodes.map(
    (node): PrReview => ({
      login: text(field(node, 'author', 'login')),
      bot: field(node, 'author', '__typename') === 'Bot',
      state: text(field(node, 'state')),
      commit: text(field(node, 'commit', 'oid')) || undefined,
    }),
  );
  const openThreads = threads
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
  const protection = field(pr, 'baseRef', 'branchProtectionRule', 'requiredStatusCheckContexts');
  return {
    number,
    state: text(field(pr, 'state')),
    isDraft: field(pr, 'isDraft') === true,
    mergeable: text(field(pr, 'mergeable')),
    head,
    base: text(field(pr, 'baseRefName')),
    required: sortedNames(list(protection).map(text)),
    checks,
    reviews,
    openThreads,
    comment: newestByPerson(
      {
        comments: [...before, ...list(field(pr, 'comments', 'nodes'))],
        reviews: reviewNodes,
        threads,
      },
      unreadable,
    ),
  };
}

/** A branch as URL path segments: `#`, `?` and `%` encoded, its `/` kept as GitHub reads it. */
const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/');

const sortedNames = (names: readonly string[]): string[] =>
  [...new Set(names.filter((name) => name !== ''))].sort();

/**
 * The check names a ruleset on the base requires: `gh api repos/{o}/{r}/rules/branches/{base}`,
 * which branch protection's `requiredStatusCheckContexts` does not list.
 */
export function rulesetChecks(rules: unknown): string[] {
  return list(rules)
    .filter((rule) => field(rule, 'type') === 'required_status_checks')
    .flatMap((rule) =>
      list(field(rule, 'parameters', 'required_status_checks')).map((one) =>
        text(field(one, 'context')),
      ),
    );
}

export async function prReady(
  number: number,
  options: CommentOptions,
  gh: Gh,
): Promise<{ readonly snapshot: PrSnapshot; readonly findings: Finding[] }> {
  const { owner, name } = await ghRepo(gh, unreadable);
  // `-f` for owner and name: `-F` types a value, so a repository named `true` became a boolean.
  const graphql = (query: string, ...more: string[]): Promise<unknown> =>
    ghJson(
      gh,
      [
        'api',
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${String(number)}`,
        ...more,
      ],
      unreadable,
    );
  const answer = await graphql(PR_QUERY);
  // `-f`, never `-F`, for a cursor: it is a string, and `-F` would read a leading `@` as a file.
  const older = await pagesAfter(answer, paging('reviews', number), (before) =>
    graphql(REVIEWS_QUERY, '-f', `before=${before}`),
  );
  const later = await pagesAfter(answer, paging('reviewThreads', number), (after) =>
    graphql(THREADS_QUERY, '-f', `after=${after}`),
  );
  const comments = await pagesAfter(answer, paging('comments', number), (before) =>
    graphql(COMMENTS_QUERY, '-f', `before=${before}`),
  );
  // Reviews and comments were read newest page first: reversed, the oldest leads.
  const read = readSnapshot(
    answer,
    older.reverse().flat(),
    later.flat(),
    comments.reverse().flat(),
  );
  const rules =
    read.base === ''
      ? []
      : rulesetChecks(
          await ghJson(
            gh,
            ['api', `repos/${owner}/${name}/rules/branches/${branchPath(read.base)}`],
            unreadable,
          ),
        );
  const snapshot = { ...read, required: sortedNames([...read.required, ...rules]) };
  return { snapshot, findings: prVerdict(snapshot, options) };
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['without-review', 'read'],
    values: ['read'],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `unknown flag(s): ${unknown.map((flag) => `--${flag}`).join(', ')} — pr-ready takes --without-review, --read <id> and --json`,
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
    {
      withoutReview: flagBool(args, 'without-review'),
      read: readTheComment(flagString(args, 'read')),
    },
    (words) => run(['gh', ...words], { cwd: root }),
  );
  const ok = findings.length === 0;
  report(
    {
      ok,
      script: SCRIPT,
      summary: ok
        ? readySummary(snapshot, flagBool(args, 'without-review'))
        : `#${String(number)} not ready: ${String(findings.length)} finding(s)`,
      findings,
      data: snapshot,
    },
    args.json,
  );
}
