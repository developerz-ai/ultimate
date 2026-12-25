// `scripts/pr-ready-verdict.ts`: whether one snapshot may merge. The failure first: #1765 merged
// over a bot's CHANGES_REQUESTED and 18 open inline threads, because `gh pr checks --required`
// listed the two branch-protection checks, both green.

import { describe, expect, test } from 'bun:test';
import { fixProblem } from '../packages/cli/src/error-contract';
import type { PrSnapshot } from './pr-ready-verdict';
import { prVerdict, readySummary } from './pr-ready-verdict';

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
  base: 'main',
  required: ['verify'],
  checks: [green(), { name: 'macos', status: 'COMPLETED', conclusion: 'SKIPPED' }],
  reviews: [bot('APPROVED')],
  openThreads: [],
  comment: undefined,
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

  test('a later approval settles an earlier request; a dismissed one no longer counts', () => {
    expect(codes(ready({ reviews: [bot('CHANGES_REQUESTED'), bot('APPROVED')] }))).toEqual([]);
    expect(codes(ready({ reviews: [bot('DISMISSED', OLD), bot('APPROVED')] }))).toEqual([]);
    // A dismissal is no approval: the head still waits for one.
    expect(codes(ready({ reviews: [bot('DISMISSED')] }))).toEqual(['X_PR_REVIEW_UNSETTLED']);
  });

  // #1832: code scanning commented on a false alarm, and a scanner never approves, so the verdict
  // could not come. Its check and its threads are its answer; it settles nothing for a reviewer.
  test('code scanning is judged by its check and its threads, never by an approval', () => {
    const scanner = { ...bot('COMMENTED'), login: 'github-advanced-security' };
    const reviews = [scanner, bot('APPROVED')];
    const checks = [green(), green('CodeQL')];
    expect(codes(ready({ reviews, checks }))).toEqual([]);

    const red = { name: 'CodeQL', status: 'COMPLETED', conclusion: 'FAILURE' };
    expect(codes(ready({ reviews, checks: [green(), red] }))).toEqual(['X_PR_CHECKS_RED']);
    const running = { name: 'CodeQL', status: 'IN_PROGRESS', conclusion: '' };
    expect(codes(ready({ reviews, checks: [green(), running] }))).toEqual([
      'X_PR_CHECKS_UNFINISHED',
    ]);
    expect(codes(ready({ reviews }))).toEqual(['X_PR_REVIEW_UNSETTLED']);
    const openThreads = [{ path: 'src/a.ts', line: 1, lastByBot: true }];
    expect(codes(ready({ reviews, checks, openThreads }))).toEqual(['X_PR_THREADS_OPEN']);

    // Alone it is no review, a reviewer's own comment is still no verdict, and a request blocks.
    expect(codes(ready({ reviews: [scanner], checks }))).toEqual(['X_PR_REVIEW_UNSETTLED']);
    expect(codes(ready({ reviews: [scanner, bot('COMMENTED')], checks }))).toEqual([
      'X_PR_REVIEW_UNSETTLED',
    ]);
    const asks = { ...scanner, state: 'CHANGES_REQUESTED' };
    expect(codes(ready({ reviews: [asks, bot('APPROVED')], checks }))).toEqual([
      'X_PR_REVIEW_UNSETTLED',
    ]);
  });

  // An inline reply posts a COMMENTED review, a draft is PENDING: neither is a verdict on the head,
  // so an old approval followed by either still waits for the bot to approve the head.
  test('an old approval then a comment or a pending review on the head is unsettled', () => {
    for (const state of ['COMMENTED', 'PENDING']) {
      const [finding, ...rest] = prVerdict(ready({ reviews: [bot('APPROVED', OLD), bot(state)] }), {
        withoutReview: false,
      });
      expect(rest).toEqual([]);
      expect(finding?.code).toBe('X_PR_REVIEW_UNSETTLED');
      expect(finding?.cause).toContain('no approval on the head commit aaaaaaaa');
    }
    const older = prVerdict(ready({ reviews: [bot('CHANGES_REQUESTED', OLD), bot('COMMENTED')] }), {
      withoutReview: false,
    });
    expect(older[0]?.cause).toContain('requested changes on bbbbbbbb');
  });

  // The head's own LATEST verdict decides: an approval for an older commit submitted after a
  // request on the head, beside an earlier approval of the head, never reads as green.
  test('a request on the head stands though an older commit is approved after it', () => {
    const [finding, ...rest] = prVerdict(
      ready({ reviews: [bot('APPROVED'), bot('CHANGES_REQUESTED'), bot('APPROVED', OLD)] }),
      { withoutReview: false },
    );
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_PR_REVIEW_UNSETTLED');
    expect(finding?.cause).toContain('requested changes on aaaaaaaa, the head commit');
  });

  // Dismissing is for a verdict a newer commit superseded, never for one on the head itself.
  test('a request on the head never offers dismissal; a superseded one does', () => {
    const fixOf = (commit: string) =>
      prVerdict(ready({ reviews: [bot('CHANGES_REQUESTED', commit)] }), { withoutReview: false })[0]
        ?.fix ?? '';
    expect(fixOf(HEAD)).not.toContain('dismiss');
    expect(fixOf(OLD)).toContain('dismiss');
  });

  test('mergeability GitHub has not computed yet is waited for, never read as mergeable', () => {
    const [finding] = prVerdict(ready({ mergeable: 'UNKNOWN' }), { withoutReview: false });
    expect(finding?.code).toBe('X_PR_UNMERGEABLE');
    expect(finding?.cause).toContain('not computed');
    expect(finding?.fix).toContain('bun run scripts/pr-ready.ts 7');
  });

  // The rollup lists only the contexts that reported: a required check that never started is absent.
  test('a required check missing from the head is unfinished, though every reported one is green', () => {
    const findings = prVerdict(ready({ required: ['verify', 'developerz.ai review'] }), {
      withoutReview: false,
    });
    expect(findings.map((finding) => finding.code)).toEqual(['X_PR_CHECKS_UNFINISHED']);
    expect(findings[0]?.cause).toContain('developerz.ai review');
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
    expect(fixOf({ mergeable: 'CONFLICTING', base: 'next' })).toContain(
      'git fetch origin next && git merge origin/next',
    );
  });

  test('the summary names a waived review as waived, never as verdicts in', () => {
    const human = { login: 'owner', bot: false, state: 'APPROVED', commit: HEAD };
    expect(readySummary(ready(), false)).toContain('review verdicts in');
    const said = { login: 'ana', association: '', at: '', url: '', body: 'ok', earlier: 0 };
    const comment = { id: '42', what: 'review' as const, ...said };
    expect(readySummary(ready({ comment }), false)).toEndWith('0 open threads, review 42 read');
    const waived = readySummary(ready({ reviews: [human] }), true);
    expect(waived).toContain('bot review waived by --without-review');
    expect(waived).not.toContain('verdicts in');
  });
});
