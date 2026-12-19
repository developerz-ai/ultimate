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

/** What a mutation callback may do to the fake GitHub: land a push, or set a thread's state. */
export interface FakeGitHub {
  /** A push landing at a precise moment: every head read after it answers `head`. */
  readonly push: (head: string) => void;
  /** GitHub's own record of a thread, whatever `gh` answered: a resolve applied as `gh` timed out. */
  readonly setResolved: (id: string, resolved: boolean) => void;
}

const idOf = (args: readonly string[]): string =>
  args.find((word) => word.startsWith('id='))?.slice(3) ?? '';

/**
 * A `gh` answering the repo name, each thread page in turn, the head re-read around mutations from
 * `heads` (the last one repeating), and each thread's `isResolved` as the mutations left it; every
 * call recorded. A resolve or reopen `mutation` answers ok moves the thread's state with it.
 */
export function fakeGh(
  pages: readonly string[],
  mutation: (args: readonly string[], github: FakeGitHub) => RunResult,
  heads: readonly string[] = [HEAD],
) {
  const calls: (readonly string[])[] = [];
  const resolved = new Map<string, boolean>();
  let next = 0;
  let reads = 0;
  let pushed: string | undefined;
  const github: FakeGitHub = {
    push: (head) => {
      pushed = head;
    },
    setResolved: (id, state) => {
      resolved.set(id, state);
    },
  };
  const gh: Gh = async (args) => {
    calls.push(args);
    if (args[0] === 'repo') return ran('{"nameWithOwner":"o/r"}');
    const query = args.find((word) => word.startsWith('query=')) ?? '';
    if (query.startsWith('query=query') && query.includes('reviewThreads'))
      return ran(pages[next++] ?? '');
    if (query.startsWith('query=query') && query.includes('node(')) {
      const isResolved = resolved.get(idOf(args)) ?? false;
      return ran(JSON.stringify({ data: { node: { isResolved } } }));
    }
    if (query.startsWith('query=query')) {
      const head = pushed ?? heads[Math.min(reads++, heads.length - 1)];
      if (head === UNREADABLE) return ran('HTTP 502: Bad Gateway', 1);
      return ran(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head } } } }));
    }
    const answer = mutation(args, github);
    if (answer.ok && query.includes('unresolveReviewThread')) resolved.set(idOf(args), false);
    else if (answer.ok && query.includes('resolveReviewThread')) resolved.set(idOf(args), true);
    return answer;
  };
  return { gh, calls, isResolved: (id: string) => resolved.get(id) ?? false };
}
