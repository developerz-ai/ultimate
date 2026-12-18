// `scripts/pr-ready.ts`: one call answers whether a PR may merge. The failure first: #1765 merged
// over a bot's CHANGES_REQUESTED and 18 open inline threads, because `gh pr checks --required`
// listed the two branch-protection checks, both green. Proved over gh's own answer shape.

import { describe, expect, test } from 'bun:test';
import { fixProblem } from '../packages/cli/src/error-contract';
import type { RunResult } from './lib/run';
import type { Gh } from './pr-ready';
import { prReady, readSnapshot } from './pr-ready';
import type { PrSnapshot } from './pr-ready-verdict';
import { prVerdict } from './pr-ready-verdict';

const HEAD = 'aaaaaaaa1111';
const OLD = 'bbbbbbbb2222';
const bot = (state: string, commit = HEAD) => ({ login: 'review-bot', bot: true, state, commit });
const green = (name = 'verify') => ({ name, status: 'COMPLETED', conclusion: 'SUCCESS' });

const ready = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  number: 7,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  head: HEAD,
  checks: [green(), { name: 'macos', status: 'COMPLETED', conclusion: 'SKIPPED' }],
  reviews: [bot('APPROVED')],
  openThreads: [],
  ...over,
});

const codes = (pr: PrSnapshot, withoutReview = false) =>
  prVerdict(pr, { withoutReview }).map((finding) => finding.code);

describe('the verdict', () => {
  test('green checks, a bot verdict on the head and no open thread: ready', () => {
    expect(codes(ready())).toEqual([]);
  });

  test('the #1765 shape: changes requested, inline replies after it, 18 open threads', () => {
    const findings = prVerdict(
      ready({
        // Each inline reply is a COMMENTED review: it must not read as the bot's latest verdict.
        reviews: [bot('CHANGES_REQUESTED'), bot('COMMENTED'), bot('COMMENTED')],
        openThreads: Array.from({ length: 18 }, (_, at) => ({
          path: 'docs/plan.md',
          line: at + 1,
          lastByBot: at < 7,
        })),
      }),
      { withoutReview: false },
    );
    expect(findings.map((finding) => finding.code)).toEqual([
      'X_PR_REVIEW_UNSETTLED',
      'X_PR_THREADS_OPEN',
    ]);
    expect(findings[1]?.cause).toContain('18 inline thread(s) unresolved, 7 with no answer');
    expect(findings[1]?.fix).toContain('docs/plan.md:1');
  });

  test('a later approval settles an earlier request; a dismissal does too', () => {
    expect(codes(ready({ reviews: [bot('CHANGES_REQUESTED'), bot('APPROVED')] }))).toEqual([]);
    expect(codes(ready({ reviews: [bot('CHANGES_REQUESTED'), bot('DISMISSED')] }))).toEqual([]);
  });

  test('a bot that has not reviewed the head commit is waited for', () => {
    const [finding] = prVerdict(ready({ reviews: [bot('APPROVED', OLD)] }), {
      withoutReview: false,
    });
    expect(finding?.code).toBe('X_PR_REVIEW_UNSETTLED');
    expect(finding?.cause).toContain('bbbbbbbb');
  });

  test('no bot review at all is unsettled, unless the absence is acknowledged', () => {
    const human = { login: 'owner', bot: false, state: 'APPROVED', commit: HEAD };
    expect(codes(ready({ reviews: [human] }))).toEqual(['X_PR_REVIEW_UNSETTLED']);
    expect(codes(ready({ reviews: [human] }), true)).toEqual([]);
  });

  test('checks: none yet, one red, one running — skipped is green', () => {
    expect(codes(ready({ checks: [] }))).toEqual(['X_PR_CHECKS_UNFINISHED']);
    const red = { name: 'gate (unit-1)', status: 'COMPLETED', conclusion: 'FAILURE' };
    const running = { name: 'gate (e2e)', status: 'IN_PROGRESS', conclusion: '' };
    const findings = prVerdict(ready({ checks: [green(), red, running] }), {
      withoutReview: false,
    });
    expect(findings.map((finding) => finding.code)).toEqual([
      'X_PR_CHECKS_RED',
      'X_PR_CHECKS_UNFINISHED',
    ]);
    expect(findings[0]?.cause).toContain('gate (unit-1) failure');
    // The red check's fix names the commands that open its failed log, on the head commit.
    const fix = findings[0]?.fix ?? '';
    expect(fixProblem(fix)).toBeUndefined();
    expect(fix).toContain(`gh run list --commit ${HEAD} --status failure`);
    expect(fix).toContain('--log-failed');
  });

  test('a draft, a closed PR and a conflict are unmergeable, each with its own fix', () => {
    const fixOf = (over: Partial<PrSnapshot>) =>
      prVerdict(ready(over), { withoutReview: false })[0]?.fix ?? '';
    expect(fixOf({ isDraft: true })).toContain('gh pr ready 7');
    expect(fixOf({ state: 'CLOSED' })).toContain('gh pr reopen 7');
    expect(fixOf({ mergeable: 'CONFLICTING' })).toContain('git merge origin/main');
  });
});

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
    expect(snapshot.checks.map((check) => check.status)).toEqual(['COMPLETED', 'PENDING']);
    expect(snapshot.reviews.map((review) => review.bot)).toEqual([true, false]);
    expect(snapshot.openThreads).toEqual([{ path: 'b.ts', line: undefined, lastByBot: true }]);
  });

  test('more than one page, or no pull request at all, is refused rather than judged', () => {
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
    const gh: Gh = async (words) => {
      asked.push(words.slice(0, 2).join(' '));
      return words[0] === 'repo'
        ? answered('{"nameWithOwner":"acme/app"}\n')
        : answered(`${JSON.stringify(answer())}\nwarning: on stderr`);
    };
    const { findings } = await prReady(7, { withoutReview: false }, gh);
    expect(asked).toEqual(['repo view', 'api graphql']);
    expect(findings.map((finding) => finding.code)).toEqual([
      'X_PR_CHECKS_UNFINISHED',
      'X_PR_REVIEW_UNSETTLED',
      'X_PR_THREADS_OPEN',
    ]);
    await expect(prReady(7, { withoutReview: false }, async () => answered('', 1))).rejects.toThrow(
      expect.objectContaining({ code: 'X_PR_READ_FAILED' }),
    );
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

  // A required status nobody has reported yet is GitHub's EXPECTED: unfinished, never a red check.
  test('a status context still EXPECTED is unfinished, not failed', () => {
    expect(codes(readSnapshot(answer(2, 'EXPECTED')))).toEqual([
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
