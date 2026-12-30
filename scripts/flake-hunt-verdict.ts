// When a flake issue is closed with nobody asked: its test has not failed for `QUIET_ROUNDS` rounds of
// its suite, or is not in the tree any more. An issue anybody else wrote in is theirs. Closing is
// cheap to be wrong about: `flake-hunt-file.ts` reopens it the next time its test fails.
//
// WHY 16. Read off the 24 hunts GitHub held on 2026-12-30, 2026-11-17 to 12-29: 86 orders of `unit`,
// 84 of `live`, 93 tests that failed. A failing test failed again 313 times, and the longest quiet
// spell before one of those was 8 rounds. Replayed over the same hunts, a bound of 8 closes 67 issues
// and one of them too early; 9 closes 50, 12 closes 40 and 16 closes 39, none of them too early. 16
// is twice the longest spell, and four weekly hunts. A test that fails one time in twenty is still
// quiet for 16 rounds 44 times in a hundred: that is what the reopening is for.

import { LABEL, titlesOf } from './flake-hunt-file';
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

/**
 * The distinct orders of `suite` that ran to their end after `since` and after the last hunt that saw
 * `title` fail. A seed replayed by hand is one order however often it runs.
 */
export function quietRounds(
  hunts: readonly Hunt[],
  title: string,
  suite: HuntSuite,
  since: string,
): number {
  const seeds = new Set<number>();
  for (const { at, rounds } of hunts) {
    if (Date.parse(at) <= Date.parse(since)) continue;
    if (rounds.some((round) => titlesOf(round).includes(title))) seeds.clear();
    else {
      for (const round of rounds) {
        if (round.suite === suite && round.complete) seeds.add(round.seed);
      }
    }
  }
  return seeds.size;
}

const REOPENS =
  'If it fails in a hunt again, the hunt reopens this issue by itself: nobody has to watch it.';

/** Close it, with its last word, or keep it, with why. `gone` is where its test went, when it did. */
export function verdictOn(
  issue: IssueNow,
  title: string,
  hunts: readonly Hunt[],
  gone?: string,
): Verdict {
  if (issue.state !== 'OPEN') return { keep: 'it is closed' };
  if (!issue.labels.nodes.some((one) => one.name === LABEL)) {
    return { keep: `it has no ${LABEL} label any more` };
  }
  const theirs = others(issue);
  if (theirs !== undefined) return { keep: theirs };
  if (hunts.at(-1)?.rounds.some((round) => titlesOf(round).includes(title))) {
    return { keep: 'it failed in the newest hunt' };
  }
  if (gone !== undefined) return { close: `${gone} ${REOPENS}` };
  const suites = suitesOf(issue);
  if (suites.length === 0) return { keep: 'it names no suite' };
  // Each filing is a failure: the newest of them is when this last failed, whatever is still held.
  const since = [issue, ...issue.comments.nodes]
    .map((one) => one.createdAt)
    .reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  const quiet = suites.map((suite) => [suite, quietRounds(hunts, title, suite, since)] as const);
  const short = quiet.find(([, count]) => count < QUIET_ROUNDS);
  if (short !== undefined) {
    return { keep: `${short[1]} of ${QUIET_ROUNDS} quiet rounds of ${short[0]}` };
  }
  const ran = quiet.map(([suite, count]) => `${count} rounds of \`${suite}\``).join(' and ');
  return {
    close: `This last failed on ${since.slice(0, 10)}. Since then ${ran} ran to their end, each in an order of its own, and it failed in none of them. ${REOPENS}`,
  };
}
