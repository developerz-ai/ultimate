// Whether one pull request may merge, decided purely from one snapshot: open and mergeable, every
// check on the HEAD commit finished green and every required one reported, every review bot's
// approval in for that commit and none asking for changes, no inline thread left open, and the newest
// comment by a person named as read (./pr-ready-comment).
// `gh pr checks --required` lists the required checks alone, so #1765 merged over 18 findings.

// why: the LEAF module, never the `@ultimat3/cli` barrel — the same import public-api.ts makes.
import { quoteArg } from '../packages/cli/src/shell-quote';
import type { Finding } from './lib/log';
import type { CommentOptions, PrComment } from './pr-ready-comment';
import { commentFindings } from './pr-ready-comment';

export interface PrCheck {
  readonly name: string;
  /** `COMPLETED` when finished; a status context reports its state here too. */
  readonly status: string;
  readonly conclusion: string;
}

export interface PrReview {
  readonly login: string;
  readonly bot: boolean;
  readonly state: string;
  readonly commit: string | undefined;
}

export interface PrThread {
  readonly path: string;
  readonly line: number | undefined;
  /** The last word on the thread is a bot's: nobody answered it. */
  readonly lastByBot: boolean;
}

export interface PrSnapshot {
  readonly number: number;
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly head: string;
  /** The branch it merges into. */
  readonly base: string;
  /** The check names the base requires — branch protection and rulesets — sorted. */
  readonly required: readonly string[];
  readonly checks: readonly PrCheck[];
  readonly reviews: readonly PrReview[];
  /** The UNRESOLVED threads only. */
  readonly openThreads: readonly PrThread[];
  /** The newest ordinary comment by a person, when there is one. */
  readonly comment: PrComment | undefined;
}

/** A finished check that did not fail: a skipped job is a job the change did not need. */
const GREEN = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);
/**
 * A review state that is a verdict. `COMMENTED` is also what every inline reply posts, `PENDING` is
 * an unsubmitted draft, and `DISMISSED` is a verdict withdrawn: none of them settles the head.
 */
const VERDICTS = new Set(['APPROVED', 'CHANGES_REQUESTED']);

const short = (sha: string | undefined): string => (sha ?? 'none').slice(0, 8);

export function prVerdict(pr: PrSnapshot, options: CommentOptions): Finding[] {
  const n = String(pr.number);
  const view = `gh pr view ${n} --web`;
  const findings: Finding[] = [];
  if (pr.state !== 'OPEN' || pr.isDraft || pr.mergeable !== 'MERGEABLE') {
    findings.push({
      code: 'X_PR_UNMERGEABLE',
      cause: `#${n} is ${pr.isDraft ? 'a draft' : pr.state.toLowerCase()}${pr.state === 'OPEN' ? mergeability(pr.mergeable) : ''}`,
      fix: unmergeableFix(n, pr),
    });
  }
  findings.push(
    ...checkFindings(n, pr),
    ...reviewFindings(n, pr, options),
    ...scannerFindings(n, pr),
  );
  if (pr.openThreads.length > 0) {
    const unanswered = pr.openThreads.filter((thread) => thread.lastByBot);
    const first = unanswered[0] ?? pr.openThreads[0];
    findings.push({
      code: 'X_PR_THREADS_OPEN',
      cause: `${String(pr.openThreads.length)} inline thread(s) unresolved, ${String(unanswered.length)} with no answer after the bot's last word — the findings the merge would ship over`,
      fix: `${view}   # fix or answer each finding on its thread, then resolve it; first: ${first?.path ?? '?'}:${String(first?.line ?? '?')}`,
    });
  }
  findings.push(...commentFindings(n, pr.comment, options));
  return findings;
}

/**
 * GitHub's code scanning posts its alerts as COMMENTED reviews and never approves, so asking it for
 * an approval is a verdict that cannot come. Its answer is its check on the head, and the threads
 * it opened, which count as open like any other. It is no reviewer: alone, nobody has reviewed.
 */
const SCANNER = { login: 'github-advanced-security', check: 'CodeQL' } as const;

const reviewerBots = (pr: PrSnapshot): readonly PrReview[] =>
  pr.reviews.filter(
    (review) => review.bot && !(review.login === SCANNER.login && review.state === 'COMMENTED'),
  );

function scannerFindings(n: string, pr: PrSnapshot): Finding[] {
  if (!pr.reviews.some((review) => review.bot && review.login === SCANNER.login)) return [];
  // Red or running is `checkFindings`' to say; one that never reported is said nowhere else.
  if (pr.checks.some((check) => check.name === SCANNER.check)) return [];
  return [
    {
      code: 'X_PR_REVIEW_UNSETTLED',
      cause: `${SCANNER.login} commented on #${n} and its ${SCANNER.check} check has not reported on the head commit ${short(pr.head)}`,
      fix: `gh pr checks ${quoteArg(n)} --watch   # then: bun run scripts/pr-ready.ts ${n}`,
    },
  ];
}

/** The summary a ready verdict prints: what was proved, and a waived review named as waived. */
export function readySummary(pr: PrSnapshot, withoutReview: boolean): string {
  const reviewed = reviewerBots(pr).length > 0;
  const review =
    withoutReview && !reviewed ? 'bot review waived by --without-review' : 'review verdicts in';
  return `#${String(pr.number)} ready to merge: ${String(pr.checks.length)} check(s) green on ${pr.head.slice(0, 8)}, ${review}, 0 open threads${pr.comment === undefined ? '' : `, comment ${pr.comment.id} read`}`;
}

/** GitHub computes mergeability lazily: `UNKNOWN` is a question it has not answered yet. */
function mergeability(mergeable: string): string {
  if (mergeable === 'MERGEABLE') return '';
  if (mergeable === 'CONFLICTING') return ' and conflicts with its base';
  return `, and GitHub has not computed whether it merges cleanly (${mergeable.toLowerCase() || 'no answer'})`;
}

function unmergeableFix(n: string, pr: PrSnapshot): string {
  if (pr.state === 'MERGED')
    return `gh pr view ${n} --json mergeCommit   # already merged: nothing to land`;
  if (pr.state !== 'OPEN') return `gh pr reopen ${n}   # only if it should still land`;
  if (pr.isDraft) return `gh pr ready ${n}`;
  if (pr.mergeable !== 'CONFLICTING')
    return `bun run scripts/pr-ready.ts ${n}   # again in a minute: GitHub answers mergeability after the first read`;
  const base = quoteArg(pr.base);
  const ref = quoteArg(`origin/${pr.base}`);
  return `git fetch origin ${base} && git merge ${ref}   # three-way merge each overlap, then push`;
}

function checkFindings(n: string, pr: PrSnapshot): Finding[] {
  const { head, checks } = pr;
  const watch = `gh pr checks ${n} --watch   # then: bun run scripts/pr-ready.ts ${n}`;
  if (checks.length === 0) {
    // Zero registered checks reads as "pass" everywhere else: CI simply has not started yet.
    return [
      {
        code: 'X_PR_CHECKS_UNFINISHED',
        cause: `#${n} has no check on its head commit yet, so nothing has passed`,
        fix: watch,
      },
    ];
  }
  const red = checks.filter((c) => c.status === 'COMPLETED' && !GREEN.has(c.conclusion));
  const running = checks.filter((c) => c.status !== 'COMPLETED');
  const findings: Finding[] = [];
  if (red.length > 0) {
    findings.push({
      code: 'X_PR_CHECKS_RED',
      cause: `on the head commit: ${red.map((c) => `${c.name} ${c.conclusion.toLowerCase()}`).join(', ')}`,
      fix: `gh run list --commit ${head} --status failure --json databaseId,name   # then: gh run view <databaseId> --log-failed, fix what it names, push, and bun run scripts/pr-ready.ts ${n}`,
    });
  }
  if (running.length > 0) {
    findings.push({
      code: 'X_PR_CHECKS_UNFINISHED',
      cause: `${String(running.length)} of ${String(checks.length)} check(s) still running on the head commit: ${running.map((c) => c.name).join(', ')}`,
      fix: watch,
    });
  }
  const reported = new Set(checks.map((c) => c.name));
  const missing = pr.required.filter((name) => !reported.has(name));
  if (missing.length > 0) {
    findings.push({
      code: 'X_PR_CHECKS_UNFINISHED',
      cause: `${String(missing.length)} required check(s) not reported on the head commit at all: ${missing.join(', ')} — a check that never started is absent from the rollup, never red`,
      fix: watch,
    });
  }
  return findings;
}

function reviewFindings(
  n: string,
  pr: PrSnapshot,
  options: { readonly withoutReview: boolean },
): Finding[] {
  const bots = [...new Set(reviewerBots(pr).map((r) => r.login))].sort();
  if (bots.length === 0) {
    if (options.withoutReview) return [];
    return [
      {
        code: 'X_PR_REVIEW_UNSETTLED',
        cause: `no review bot has reviewed #${n} yet`,
        fix: `bun run scripts/pr-ready.ts ${n}   # again within ~15 min of CI green; a bot that never posts: run the replacement review (.claude/commands/feature.md, "Reviews"), fix and list its findings in the PR body, then add --without-review`,
      },
    ];
  }
  const findings: Finding[] = [];
  for (const bot of bots) {
    const own = pr.reviews.filter((r) => r.login === bot);
    const verdicts = own.filter((r) => VERDICTS.has(r.state));
    // The head's own LATEST verdict decides it: an approval of an older commit submitted after a
    // request on the head, beside an earlier approval of the head, must not read as green.
    const onHead = verdicts.filter((r) => r.commit === pr.head).at(-1);
    const latest = verdicts.at(-1);
    const verdict = onHead?.state === 'CHANGES_REQUESTED' ? onHead : latest;
    if (verdict?.state === 'CHANGES_REQUESTED') {
      const onHead = verdict.commit === pr.head;
      findings.push({
        code: 'X_PR_REVIEW_UNSETTLED',
        cause: `${bot} requested changes on ${short(verdict.commit)}${onHead ? ', the head commit' : ' and has not approved since'}`,
        fix: onHead
          ? `gh pr view ${n} --web   # fix every finding and push for a re-review: a request on the head commit stands until the bot reviews again`
          : `gh pr view ${n} --web   # fix every finding and push for a re-review; superseded by ${short(pr.head)} with CI green and 0 open threads: dismiss it (.claude/commands/feature.md, "CodeRabbit's stale verdict")`,
      });
    } else if (onHead?.state !== 'APPROVED') {
      const last = own.at(-1);
      findings.push({
        code: 'X_PR_REVIEW_UNSETTLED',
        cause: `${bot} has no approval on the head commit ${short(pr.head)} — its last review is ${(last?.state ?? 'none').toLowerCase()} on ${short(last?.commit)}, and a comment, a draft or a dismissal is no verdict`,
        fix: `bun run scripts/pr-ready.ts ${n}   # again once ${bot} has approved ${short(pr.head)}; CodeRabbit: gh pr comment ${n} --body '@coderabbitai review' (non-main base), then '@coderabbitai approve' once its findings are resolved`,
      });
    }
  }
  return findings;
}
