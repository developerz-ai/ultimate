// When a flake issue is closed with nobody asked: its test failed in none of the last `QUIET_ROUNDS`
// rounds of each suite, and the hunts that ran them prove it (`flake-hunt-history.ts`). An issue
// anybody else wrote in is theirs. A test since deleted is quiet too, and needs no rule of its own.
// Closing is cheap to be wrong about: `flake-hunt-file.ts` reopens it the next time its test fails.
//
// WHY 16. Read off the 24 hunts GitHub held on 2026-12-30, 2026-11-17 to 12-29: 86 orders of `unit`,
// 84 of `live`, 93 tests that failed. A failing test failed again 313 times, and the longest quiet
// spell before one of those was 8 rounds. Replayed over the same hunts, a bound of 8 closes 67 issues
// and one of them too early; 9 closes 50, 12 closes 40 and 16 closes 39, none of them too early. 16
// is twice the longest spell, and four weekly hunts. A test that fails one time in twenty is still
// quiet for 16 rounds 44 times in a hundred: that is what the reopening is for.

import { LABEL } from './flake-hunt-file';
import type { Hunt } from './flake-hunt-history';
import { HUNT_SUITES } from './flake-hunt-round';

/** Rounds of each suite, each in another order, a test must not fail in. The header says why 16. */
export const QUIET_ROUNDS = 16;

/** The hunt's own account, as GraphQL names it: an app, never a person of that name. */
const HUNTER = { login: 'github-actions', __typename: 'Bot' };
interface Account {
  readonly login?: string;
  readonly __typename?: string;
}
interface Written {
  readonly createdAt: string;
  readonly author: Account | null;
  readonly editor: Account | null;
}
/** One issue as it stands now, who wrote in it included. */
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

const isAfter = (at: string, since: string): boolean => Date.parse(at) > Date.parse(since);

/** Close it, with its last word, or keep it, with why. */
export function verdictOn(issue: IssueNow, title: string, hunts: readonly Hunt[]): Verdict {
  if (issue.state !== 'OPEN') return { keep: 'it is closed' };
  if (!issue.labels.nodes.some((one) => one.name === LABEL)) {
    return { keep: `it has no ${LABEL} label any more` };
  }
  const theirs = others(issue);
  if (theirs !== undefined) return { keep: theirs };
  // Each filing is a failure, so is one a hunt holds and nobody could file, and so may be any in a
  // hunt that proves nothing: the count starts after the newest of them.
  const since = [
    ...[issue, ...issue.comments.nodes].map((one) => one.createdAt),
    ...hunts.filter((hunt) => !hunt.proves || hunt.failed.has(title)).map((hunt) => hunt.at),
  ].reduce((a, b) => (isAfter(b, a) ? b : a));
  const after = hunts.filter((hunt) => isAfter(hunt.at, since));
  const quiet = Math.min(
    ...HUNT_SUITES.map((suite) => new Set(after.flatMap((hunt) => hunt.seeds[suite])).size),
  );
  const day = since.slice(0, 10);
  if (quiet < QUIET_ROUNDS)
    return { keep: `${quiet} of ${QUIET_ROUNDS} quiet rounds since ${day}` };
  return {
    close: `Since ${day} each suite ran to its end ${quiet} times, each time in an order of its own, and this failed in none of them. If it fails in a hunt again, the hunt reopens this issue by itself: nobody has to watch it.`,
  };
}
