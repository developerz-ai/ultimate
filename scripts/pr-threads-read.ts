// The read half of a review-thread sweep: one query about the pull request through an injectable
// `gh`, its head, and every unresolved thread on it — refused when a page names no cursor or was
// read at another head. `pr-threads.ts`'s `--dump` and `pr-threads-resolve.ts` both read through it.

import type { Gh, Paging } from './lib/gh-graphql';
import { field, ghJson, ghRepo, list, PAGE, pageOf, pagesAfter, text } from './lib/gh-graphql';
import { ScriptError } from './lib/script-error';
import type { ReviewThread } from './pr-threads-plan';

export const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
headRefOid
reviewThreads(first:${PAGE},after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:1){nodes{body author{login}}} latest:comments(last:1){nodes{body}}}}
}}}`;
export const HEAD_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid}}}';
export const ghFailed = (cause: string): ScriptError =>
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

export type Repo = { readonly owner: string; readonly name: string };

/**
 * One query about the pull request. `-f`, never `-F`, for every string: `-F` reads a leading `@`
 * as a file and types `true` as a boolean, so a repository named `true` failed the `String!`
 * variable. `-F` for the number only.
 */
export const askPr = (gh: Gh, repo: Repo, pr: number, query: string, ...more: string[]) =>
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

export const headOf = (answer: unknown): string =>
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
