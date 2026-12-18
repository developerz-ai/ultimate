// Whether one pull request may merge, decided purely from one GraphQL snapshot: open and
// mergeable, every check on the HEAD commit finished green, every review bot's verdict in for that
// commit and none asking for changes, no inline thread left open. `gh pr checks --required` lists
// the branch-protection checks alone (2 here), so #1765 merged over 18 bot findings it never showed.

import type { Finding } from './lib/log';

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
  readonly checks: readonly PrCheck[];
  readonly reviews: readonly PrReview[];
  /** The UNRESOLVED threads only. */
  readonly openThreads: readonly PrThread[];
}

/** A finished check that did not fail: a skipped job is a job the change did not need. */
const GREEN = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);
/** A review state that is a verdict; `COMMENTED` is also what every inline reply posts. */
const VERDICTS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

const short = (sha: string | undefined): string => (sha ?? 'none').slice(0, 8);

export function prVerdict(pr: PrSnapshot, options: { readonly withoutReview: boolean }): Finding[] {
  const n = String(pr.number);
  const view = `gh pr view ${n} --web`;
  const findings: Finding[] = [];
  if (pr.state !== 'OPEN' || pr.isDraft || pr.mergeable === 'CONFLICTING') {
    findings.push({
      code: 'X_PR_UNMERGEABLE',
      cause: `#${n} is ${pr.isDraft ? 'a draft' : pr.state.toLowerCase()}${pr.mergeable === 'CONFLICTING' ? ' and conflicts with its base' : ''}`,
      fix: unmergeableFix(n, pr),
    });
  }
  findings.push(...checkFindings(n, pr.head, pr.checks), ...reviewFindings(n, pr, options));
  if (pr.openThreads.length > 0) {
    const unanswered = pr.openThreads.filter((thread) => thread.lastByBot);
    const first = unanswered[0] ?? pr.openThreads[0];
    findings.push({
      code: 'X_PR_THREADS_OPEN',
      cause: `${String(pr.openThreads.length)} inline thread(s) unresolved, ${String(unanswered.length)} with no answer after the bot's last word — the findings the merge would ship over`,
      fix: `${view}   # fix or answer each finding on its thread, then resolve it; first: ${first?.path ?? '?'}:${String(first?.line ?? '?')}`,
    });
  }
  return findings;
}

function unmergeableFix(n: string, pr: PrSnapshot): string {
  if (pr.state === 'MERGED')
    return `gh pr view ${n} --json mergeCommit   # already merged: nothing to land`;
  if (pr.state !== 'OPEN') return `gh pr reopen ${n}   # only if it should still land`;
  if (pr.isDraft) return `gh pr ready ${n}`;
  return 'git fetch origin main && git merge origin/main   # three-way merge each overlap, then push';
}

function checkFindings(n: string, head: string, checks: readonly PrCheck[]): Finding[] {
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
  return findings;
}

function reviewFindings(
  n: string,
  pr: PrSnapshot,
  options: { readonly withoutReview: boolean },
): Finding[] {
  const bots = [...new Set(pr.reviews.filter((r) => r.bot).map((r) => r.login))].sort();
  if (bots.length === 0) {
    if (options.withoutReview) return [];
    return [
      {
        code: 'X_PR_REVIEW_UNSETTLED',
        cause: `no review bot has reviewed #${n} yet`,
        fix: `bun run scripts/pr-ready.ts ${n}   # again within ~15 min of CI green; a bot that never posts: name it in the PR body, then add --without-review`,
      },
    ];
  }
  const findings: Finding[] = [];
  for (const bot of bots) {
    const own = pr.reviews.filter((r) => r.login === bot);
    const verdict = own.filter((r) => VERDICTS.has(r.state)).at(-1);
    if (verdict?.state === 'CHANGES_REQUESTED') {
      findings.push({
        code: 'X_PR_REVIEW_UNSETTLED',
        cause: `${bot} requested changes on ${short(verdict.commit)}${verdict.commit === pr.head ? ', the head commit' : ' and has not reviewed since'}`,
        fix: `gh pr view ${n} --web   # fix every finding and push for a re-review; stale with CI green and 0 open threads: dismiss it (.claude/commands/feature.md, "CodeRabbit's stale verdict")`,
      });
    } else if (!own.some((r) => r.commit === pr.head)) {
      findings.push({
        code: 'X_PR_REVIEW_UNSETTLED',
        cause: `${bot} last reviewed ${short(own.at(-1)?.commit)}, not the head commit ${short(pr.head)}`,
        fix: `bun run scripts/pr-ready.ts ${n}   # again once ${bot} has reviewed ${short(pr.head)}; CodeRabbit on a non-main base: gh pr comment ${n} --body '@coderabbitai review'`,
      });
    }
  }
  return findings;
}
