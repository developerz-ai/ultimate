// `scripts/pr-ready.ts`: gh's answer read whole or refused — every page of reviews and threads, a
// status context nobody reported yet — and judged. Proved over gh's own answer shape.

import { describe, expect, test } from 'bun:test';
import type { RunResult } from './lib/run';
import type { Gh } from './pr-ready';
import { prReady, readSnapshot } from './pr-ready';
import { prVerdict } from './pr-ready-verdict';

const HEAD = 'aaaaaaaa1111';

/** gh's GraphQL answer for one pull request, the fields `PR_QUERY` asks for. */
const answer = (threadsTotal = 2, deployState = 'PENDING') => ({
  data: {
    repository: {
      pullRequest: {
        number: 7,
        state: 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        headRefOid: HEAD,
        baseRefName: 'main',
        baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ['verify'] } },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    totalCount: 2,
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'verify',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                      },
                      { __typename: 'StatusContext', context: 'deploy', state: deployState },
                    ],
                  },
                },
              },
            },
          ],
        },
        reviews: {
          nodes: [
            {
              state: 'CHANGES_REQUESTED',
              author: { login: 'review-bot', __typename: 'Bot' },
              commit: { oid: HEAD },
            },
            {
              state: 'COMMENTED',
              author: { login: 'owner', __typename: 'User' },
              commit: { oid: HEAD },
            },
          ],
        },
        comments: { nodes: [] },
        reviewThreads: {
          totalCount: threadsTotal,
          nodes: [
            { isResolved: true, path: 'a.ts', line: 1, comments: { nodes: [] } },
            {
              isResolved: false,
              path: 'b.ts',
              line: null,
              comments: { nodes: [{ author: { login: 'review-bot', __typename: 'Bot' } }] },
            },
          ],
        },
      },
    },
  },
});

describe('reading gh', () => {
  test('the answer becomes a snapshot: a pending status context, a bot, the open thread only', () => {
    const snapshot = readSnapshot(answer());
    expect(snapshot.base).toBe('main');
    expect(snapshot.required).toEqual(['verify']);
    expect(snapshot.checks.map((check) => check.status)).toEqual(['COMPLETED', 'PENDING']);
    expect(snapshot.reviews.map((review) => review.bot)).toEqual([true, false]);
    expect(snapshot.openThreads).toEqual([{ path: 'b.ts', line: undefined, lastByBot: true }]);
  });

  test('threads short of their count, or no pull request at all, is refused rather than judged', () => {
    expect(() => readSnapshot(answer(101))).toThrow(
      expect.objectContaining({ code: 'X_PR_READ_FAILED' }),
    );
    expect(() => readSnapshot({ data: { repository: { pullRequest: null } } })).toThrow(
      expect.objectContaining({ code: 'X_PR_READ_FAILED' }),
    );
  });

  test('prReady asks gh for the repository, then the pull request, and judges it', async () => {
    const asked: string[] = [];
    const answered = (output: string, code = 0): RunResult => ({
      command: [],
      code,
      ok: code === 0,
      output,
      durationMs: 1,
      timedOut: false,
    });
    // The base's rulesets require a check the head never reported: read, and waited for.
    const rules = [
      { type: 'deletion' },
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'developerz.ai review' }] },
      },
    ];
    const gh: Gh = async (words) => {
      asked.push(words.slice(0, 2).join(' '));
      if (words[0] === 'repo') return answered('{"nameWithOwner":"acme/app"}\n');
      if (words[1]?.includes('/rules/branches/')) return answered(`${JSON.stringify(rules)}\n`);
      return answered(`${JSON.stringify(answer())}\nwarning: on stderr`);
    };
    const { snapshot, findings } = await prReady(7, { withoutReview: false }, gh);
    expect(asked).toEqual(['repo view', 'api graphql', 'api repos/acme/app/rules/branches/main']);
    expect(snapshot.required).toEqual(['developerz.ai review', 'verify']);
    expect(findings.map((finding) => finding.code)).toEqual([
      'X_PR_CHECKS_UNFINISHED',
      'X_PR_CHECKS_UNFINISHED',
      'X_PR_REVIEW_UNSETTLED',
      'X_PR_THREADS_OPEN',
    ]);
    expect(findings[1]?.cause).toContain('developerz.ai review');
    await expect(prReady(7, { withoutReview: false }, async () => answered('', 1))).rejects.toThrow(
      expect.objectContaining({ code: 'X_PR_READ_FAILED' }),
    );
  });

  // `-F` types its value: a repository named `true` became a boolean for a `String!`. And a base
  // branch is a URL path segment: `release#canary` unencoded asked for the rules of `release`.
  test('owner and name go as strings, the PR number typed, the base branch encoded', async () => {
    const calls: (readonly string[])[] = [];
    const based = answer();
    based.data.repository.pullRequest.baseRefName = 'release/#canary';
    const gh: Gh = async (words) => {
      calls.push(words);
      if (words[0] === 'repo') return ok('{"nameWithOwner":"acme/true"}');
      if (words[1]?.includes('/rules/branches/')) return ok('[]');
      return ok(JSON.stringify(based));
    };
    await prReady(7, { withoutReview: false }, gh);
    const graphql = calls.find((words) => words[1] === 'graphql') ?? [];
    expect(graphql.join(' ')).toContain('-f owner=acme -f name=true -F number=7');
    expect(calls.at(-1)).toEqual(['api', 'repos/acme/true/rules/branches/release/%23canary']);
  });

  // Every inline reply posts its own COMMENTED review, so a busy PR runs past one page of 100, and
  // `reviews(last:100)` alone dropped the bot's earlier CHANGES_REQUESTED: one COMMENTED review on
  // the head then read as a review of the head, and the script answered ready.
  test('reviews past one page are read back to the first, and an old request still blocks', async () => {
    const reply = {
      state: 'COMMENTED',
      author: { login: 'review-bot', __typename: 'Bot' },
      commit: { oid: HEAD },
    };
    const latest = answer();
    latest.data.repository.pullRequest.reviews = {
      pageInfo: { hasPreviousPage: true, startCursor: 'cursor-2' },
      nodes: Array.from({ length: 100 }, () => reply),
    } as typeof latest.data.repository.pullRequest.reviews;
    const older = (cursor: string) => ({
      data: {
        repository: {
          pullRequest: {
            reviews:
              cursor === 'cursor-2'
                ? {
                    pageInfo: { hasPreviousPage: true, startCursor: 'cursor-1' },
                    nodes: Array.from({ length: 100 }, () => reply),
                  }
                : {
                    pageInfo: { hasPreviousPage: false, startCursor: 'cursor-0' },
                    nodes: [{ ...reply, state: 'CHANGES_REQUESTED' }],
                  },
          },
        },
      },
    });
    const befores: string[] = [];
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok('{"nameWithOwner":"acme/app"}');
      if (words[1]?.includes('/rules/branches/')) return ok('[]');
      const before = words.find((word) => word.startsWith('before='));
      if (before === undefined) return ok(JSON.stringify(latest));
      befores.push(before.slice('before='.length));
      return ok(JSON.stringify(older(before.slice('before='.length))));
    };
    const { snapshot, findings } = await prReady(7, { withoutReview: true }, gh);
    expect(befores).toEqual(['cursor-2', 'cursor-1']);
    expect(snapshot.reviews).toHaveLength(201);
    expect(snapshot.reviews[0]?.state).toBe('CHANGES_REQUESTED');
    const unsettled = findings.find((finding) => finding.code === 'X_PR_REVIEW_UNSETTLED');
    expect(unsettled?.cause).toContain('requested changes');
  });

  test('a page that says there is more and names no cursor is refused, never judged short', async () => {
    const latest = answer();
    latest.data.repository.pullRequest.reviews = {
      pageInfo: { hasPreviousPage: true, startCursor: null },
      nodes: [],
    } as unknown as typeof latest.data.repository.pullRequest.reviews;
    let reads = 0;
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok('{"nameWithOwner":"acme/app"}');
      if (words[1]?.includes('/rules/branches/')) return ok('[]');
      reads += 1;
      return ok(JSON.stringify(latest));
    };
    await expect(prReady(7, { withoutReview: false }, gh)).rejects.toThrow(
      expect.objectContaining({
        code: 'X_PR_READ_FAILED',
        cause: expect.stringContaining('names no cursor'),
      }),
    );
    expect(reads).toBe(1);
  });

  // #1782 had 156 threads, and one read of 100 refused it outright ("judge it by hand"): a big PR
  // got no verdict at all. Threads are read forward, a page at a time, like reviews are read back.
  test('threads past one page are read to the last, and an open one on page two still blocks', async () => {
    const resolved = { isResolved: true, path: 'a.ts', line: 1, comments: { nodes: [] } };
    const open = {
      isResolved: false,
      path: 'late.ts',
      line: 9,
      comments: { nodes: [{ author: { login: 'review-bot', __typename: 'Bot' } }] },
    };
    const first = answer(156);
    first.data.repository.pullRequest.reviews.nodes = [];
    first.data.repository.pullRequest.reviewThreads = {
      totalCount: 156,
      pageInfo: { hasNextPage: true, endCursor: 'thread-1' },
      nodes: Array.from({ length: 100 }, () => resolved),
    } as typeof first.data.repository.pullRequest.reviewThreads;
    const next = {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              totalCount: 156,
              pageInfo: { hasNextPage: false, endCursor: 'thread-2' },
              nodes: [...Array.from({ length: 55 }, () => resolved), open],
            },
          },
        },
      },
    };
    const afters: string[] = [];
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok('{"nameWithOwner":"acme/app"}');
      if (words[1]?.includes('/rules/branches/')) return ok('[]');
      const after = words.find((word) => word.startsWith('after='));
      if (after === undefined) return ok(JSON.stringify(first));
      afters.push(after.slice('after='.length));
      return ok(JSON.stringify(next));
    };
    const { snapshot, findings } = await prReady(7, { withoutReview: true }, gh);
    expect(afters).toEqual(['thread-1']);
    expect(snapshot.openThreads).toEqual([{ path: 'late.ts', line: 9, lastByBot: true }]);
    expect(findings.map((finding) => finding.code)).toContain('X_PR_THREADS_OPEN');
  });

  test('a thread page that says there is more and names no cursor is refused', async () => {
    const first = answer(150);
    first.data.repository.pullRequest.reviewThreads = {
      totalCount: 150,
      pageInfo: { hasNextPage: true, endCursor: null },
      nodes: [],
    } as unknown as typeof first.data.repository.pullRequest.reviewThreads;
    let reads = 0;
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok('{"nameWithOwner":"acme/app"}');
      if (words[1]?.includes('/rules/branches/')) return ok('[]');
      reads += 1;
      return ok(JSON.stringify(first));
    };
    await expect(prReady(7, { withoutReview: false }, gh)).rejects.toThrow(
      expect.objectContaining({
        code: 'X_PR_READ_FAILED',
        cause: expect.stringContaining('names no cursor'),
      }),
    );
    expect(reads).toBe(1);
  });

  // The page cap: a cursor that never ends (or a PR past it) is judged by hand, never looped on.
  test('threads past the page cap are refused, never read forever', async () => {
    const endless = answer(9_999);
    endless.data.repository.pullRequest.reviewThreads = {
      totalCount: 9_999,
      pageInfo: { hasNextPage: true, endCursor: 'again' },
      nodes: [],
    } as unknown as typeof endless.data.repository.pullRequest.reviewThreads;
    let reads = 0;
    const gh: Gh = async (words) => {
      if (words[0] === 'repo') return ok('{"nameWithOwner":"acme/app"}');
      if (words[1]?.includes('/rules/branches/')) return ok('[]');
      reads += 1;
      return ok(JSON.stringify(endless));
    };
    await expect(prReady(7, { withoutReview: false }, gh)).rejects.toThrow(
      expect.objectContaining({
        code: 'X_PR_READ_FAILED',
        cause: expect.stringContaining('threads'),
      }),
    );
    expect(reads).toBe(50);
  });

  // A required status nobody has reported yet is GitHub's EXPECTED: unfinished, never a red check.
  test('a status context still EXPECTED is unfinished, not failed', () => {
    const verdict = prVerdict(readSnapshot(answer(2, 'EXPECTED')), { withoutReview: false });
    expect(verdict.map((finding) => finding.code)).toEqual([
      'X_PR_CHECKS_UNFINISHED',
      'X_PR_REVIEW_UNSETTLED',
      'X_PR_THREADS_OPEN',
    ]);
  });
});

const ok = (output: string): RunResult => ({
  command: [],
  code: 0,
  ok: true,
  output: `${output}\n`,
  durationMs: 1,
  timedOut: false,
});
