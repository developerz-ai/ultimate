// A recording `gh` for the review-thread sweep's tests: thread pages, head reads and mutations
// answered in order, every call kept — so no test reaches GitHub, and each call is asserted.

import type { Gh } from './lib/gh-graphql';
import type { RunResult } from './lib/run';

export const ran = (output: string, code = 0): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 1,
  timedOut: false,
});

export const HEAD = 'abc1234def5678abc1234def5678abc1234def56';
/** A head read that fails: `gh` answers an error, not JSON. */
export const UNREADABLE = 'unreadable';
export const PUSHED = '9999999def5678abc1234def5678abc1234def56';

/** A verdict TSV bound to the head its fixes were verified on: `# head <sha>` first. */
export const bound = (path: string, body: string, head = HEAD) => ({
  path,
  text: `# head ${head}\n${body}`,
});

export const node = (
  id: string,
  path: string,
  isResolved = false,
  lastReply = `finding ${id}`,
) => ({
  id,
  isResolved,
  path,
  line: 7,
  comments: { nodes: [{ body: `finding ${id}`, author: { login: 'bot' } }] },
  latest: { nodes: [{ body: lastReply }] },
});

export const page = (nodes: readonly unknown[], endCursor?: string, head = HEAD) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          reviewThreads: { pageInfo: { hasNextPage: endCursor !== undefined, endCursor }, nodes },
        },
      },
    },
  });

/**
 * A `gh` answering the repo name, each thread page in turn, and the head re-read before each
 * mutation from `heads` (the last one repeating); every call recorded.
 */
export function fakeGh(
  pages: readonly string[],
  mutation: (args: readonly string[], push: (head: string) => void) => RunResult,
  heads: readonly string[] = [HEAD],
) {
  const calls: (readonly string[])[] = [];
  let next = 0;
  let reads = 0;
  let pushed: string | undefined;
  // A push landing at a precise moment: every head read after it answers `head`.
  const push = (head: string): void => {
    pushed = head;
  };
  const gh: Gh = async (args) => {
    calls.push(args);
    if (args[0] === 'repo') return ran('{"nameWithOwner":"o/r"}');
    if (args.some((word) => word.startsWith('query=query') && word.includes('reviewThreads')))
      return ran(pages[next++] ?? '');
    if (args.some((word) => word.startsWith('query=query'))) {
      const head = pushed ?? heads[Math.min(reads++, heads.length - 1)];
      if (head === UNREADABLE) return ran('HTTP 502: Bad Gateway', 1);
      return ran(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head } } } }));
    }
    return mutation(args, push);
  };
  return { gh, calls };
}
