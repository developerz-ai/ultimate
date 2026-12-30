// When a flake issue is closed with nobody asked: its test has not failed for `QUIET_ROUNDS` rounds of
// its suite, or its file left the tree. An issue anybody else wrote in is theirs. Closing is
// cheap to be wrong about: `flake-hunt-file.ts` reopens it the next time its test fails.
//
// WHY 16. Read off the 24 hunts GitHub held on 2026-12-30, 2026-11-17 to 12-29: 86 orders of `unit`,
// 84 of `live`, 93 tests that failed. A failing test failed again 313 times, and the longest quiet
// spell before one of those was 8 rounds. Replayed over the same hunts, a bound of 8 closes 67 issues
// and one of them too early; 9 closes 50, 12 closes 40 and 16 closes 39, none of them too early. 16
// is twice the longest spell, and four weekly hunts. A test that fails one time in twenty is still
// quiet for 16 rounds 44 times in a hundred: that is what the reopening is for.

import { LABEL } from './flake-hunt-file';
import type { Hunt } from './flake-hunt-history';
import type { HuntSuite } from './flake-hunt-round';
import { HUNT_SUITES } from './flake-hunt-round';

/** Rounds of its suite, each in another order, a test must not fail in. The header says why 16. */
export const QUIET_ROUNDS = 16;

/** The hunt's own account, as GraphQL names it: an app, never a person of that name. */
const HUNTER = { login: 'github-actions', __typename: 'Bot' };
interface Account {
  readonly login?: string;
  readonly __typename?: string;
}
interface Written {
  readonly createdAt: string;
  readonly body: string;
  readonly author: Account | null;
  readonly editor: Account | null;
}
/** One issue as it stands now, everything said in it included. */
export interface IssueNow extends Written {
  readonly state: string;
  readonly labels: { readonly nodes: readonly { readonly name: string }[] };
  readonly comments: { readonly totalCount: number; readonly nodes: readonly Written[] };
}

export type Verdict = { readonly close: string } | { readonly keep: string };

const isHunter = (who: Account | null): boolean =>
  who?.login === HUNTER.login && who.__typename === HUNTER.__typename;

/** Whose issue it is, when it is not the hunt's alone; undefined when nobody else wrote in it. */
function others(issue: IssueNow): string | undefined {
  const { nodes, totalCount } = issue.comments;
  if (totalCount > nodes.length)
    return `${totalCount} comments, of which ${nodes.length} were read`;
  for (const one of [issue, ...nodes]) {
    if (!isHunter(one.author)) return `${one.author?.login ?? 'a deleted account'} wrote in it`;
    if (one.editor !== null && !isHunter(one.editor)) return `${one.editor.login} edited it`;
  }
  return undefined;
}

/** The suites the hunt named in what it filed: the table each filing opens with. */
const suitesOf = (issue: IssueNow): readonly HuntSuite[] => {
  const said = [issue, ...issue.comments.nodes].map((one) => one.body).join('\n');
  return HUNT_SUITES.filter((suite) =>
    new RegExp(`^\\| ${suite} \\| \\d+ \\| \\d+ \\|`, 'm').test(said),
  );
};

/** The distinct orders of `suite` that ran to their end in the hunts after `since`. */
const quietRounds = (hunts: readonly Hunt[], suite: HuntSuite, since: string): number =>
  new Set(hunts.filter((hunt) => isAfter(hunt.at, since)).flatMap((hunt) => hunt.orders[suite]))
    .size;

const isAfter = (at: string, since: string): boolean => Date.parse(at) > Date.parse(since);
const latest = (dates: readonly string[]): string =>
  dates.reduce((a, b) => (isAfter(b, a) ? b : a), new Date(0).toISOString());

const REOPENS =
  'If it fails in a hunt again, the hunt reopens this issue by itself: nobody has to watch it.';

/** What the checkout says of the issue's test. */
export interface TestNow {
  /** Its file is not in the tree: it cannot fail again. */
  readonly gone?: string | undefined;
  /**
   * Its file lists no test of its name. No proof that it is gone: a test may be registered only where
   * a service is up, and the names are asked where none is. It adds to the last word, nothing more.
   */
  readonly unlisted?: string | undefined;
}

/** Close it, with its last word, or keep it, with why. */
export function verdictOn(
  issue: IssueNow,
  title: string,
  hunts: readonly Hunt[],
  test: TestNow = {},
): Verdict {
  if (issue.state !== 'OPEN') return { keep: 'it is closed' };
  if (!issue.labels.nodes.some((one) => one.name === LABEL)) {
    return { keep: `it has no ${LABEL} label any more` };
  }
  const theirs = others(issue);
  if (theirs !== undefined) return { keep: theirs };
  if (hunts.at(-1)?.failed.has(title)) return { keep: 'it failed in the newest hunt' };
  if (test.gone !== undefined) return { close: `${test.gone} ${REOPENS}` };
  const filed = suitesOf(issue);
  if (filed.length === 0) return { keep: 'it names no suite' };
  const failures = hunts.filter((hunt) => hunt.failed.has(title));
  const suites = HUNT_SUITES.filter(
    (suite) => filed.includes(suite) || failures.some((hunt) => hunt.failed.get(title)?.has(suite)),
  );
  // Each filing is a failure, and so is one a hunt holds and nobody could file.
  const said = [issue, ...issue.comments.nodes].map((one) => one.createdAt);
  const failedAt = latest([...said, ...failures.map((hunt) => hunt.at)]);
  const unreadAt = latest(hunts.filter((hunt) => hunt.unread).map((hunt) => hunt.at));
  const since = latest([failedAt, unreadAt]);
  const quiet = suites.map((suite) => [suite, quietRounds(hunts, suite, since)] as const);
  const short = quiet.find(([, count]) => count < QUIET_ROUNDS);
  if (short !== undefined) {
    const after = isAfter(unreadAt, failedAt)
      ? ` since the hunt of ${unreadAt.slice(0, 10)}, of which not every round could be read`
      : '';
    return { keep: `${short[1]} of ${QUIET_ROUNDS} quiet rounds of ${short[0]}${after}` };
  }
  const ran = quiet.map(([suite, count]) => `${count} rounds of \`${suite}\``).join(' and ');
  const unlisted = test.unlisted === undefined ? '' : `${test.unlisted} `;
  return {
    close: `This last failed on ${failedAt.slice(0, 10)}. Since then ${ran} ran to their end, each in an order of its own, and it failed in none of them. ${unlisted}${REOPENS}`,
  };
}
