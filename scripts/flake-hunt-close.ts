// When an open flake issue has had its answer. A hunt's four orders are few: over 24 hunts a test that
// had failed stayed quiet for up to 8 orders and failed again, and a close after 8 was too early for
// one of 67 (docs/history/ci-split.md). So two hunts in a row close an issue, each with the seeds
// recorded on it green as well. The first says so on the issue, and the second closes it only when that
// is still the last word there: a failure, a person's comment, a hunt that could not answer or the same
// hunt run again is no such word, and the two start again. To close a live one is the only harm here;
// one left open costs a person a glance.

import type { Replay } from './flake-hunt-replay';
import { fileAloneCommand, type HuntSuite, isSeed } from './flake-hunt-round';
import { fence } from './lib/issue-ledger';
import { issueExcerpt } from './lib/issue-text';

/** How a comment that records a failure begins. It is on every issue filed since the hunt began. */
export const SAW_FAIL = '`flake-hunt` saw this fail';
/** How the word of a green hunt begins. The dot ends the number: hunt 5 is not hunt 57. */
const sawPass = (hunt: number | undefined): string =>
  `\`flake-hunt\` saw this pass${hunt === undefined ? '' : ` in hunt ${hunt}`}.`;
/** Who the workflow's own token writes as: a pass somebody else wrote is no evidence. */
const BOT = 'github-actions';

export interface Order {
  readonly suite: HuntSuite;
  /** The round of the hunt, or `replay` for a file run alone under a recorded seed. */
  readonly round: number | 'replay';
  readonly seed: number;
}

/** The table every comment carries, and `seedsIn` reads back. */
export const orderTable = (orders: readonly Order[]): string =>
  [
    '| suite | round | seed |',
    '|---|---|---|',
    ...orders.map(({ suite, round, seed }) => `| ${suite} | ${round} | ${seed} |`),
  ].join('\n');

const ROW = /^\| (?:unit|live) \| (?:\d+|replay) \| (\d+) \|\r?$/gm;
/** The table stands before the first code block. In one, a row is something a test printed. */
const seedsIn = (text: string): readonly number[] =>
  [...(text.split(/^```/m, 1)[0] ?? '').matchAll(ROW)]
    .map(([, seed]) => Number(seed))
    .filter(isSeed);

export interface IssueHistory {
  /** Every seed the test failed under, whoever wrote it down: one more only keeps the issue open. */
  readonly recorded: readonly number[];
  /** Whether the last word on the issue is that the hunt right before this one passed it. */
  readonly passedBefore: boolean;
}

/** What an issue says of its test to hunt `hunt`, its comments oldest first. */
export function historyOf(
  body: string,
  comments: readonly { readonly author: string; readonly body: string }[],
  hunt?: number,
): IssueHistory {
  const failures = comments.map((said) => said.body).filter((said) => said.startsWith(SAW_FAIL));
  const last = comments.at(-1);
  return {
    recorded: [...new Set([body, ...failures].flatMap(seedsIn))],
    passedBefore:
      hunt !== undefined && last?.author === BOT && last.body.startsWith(sawPass(hunt - 1)),
  };
}

/** What a hunt has to say on one open issue, and whether it closes it. */
export interface Answer extends Pick<Replay, 'number' | 'title' | 'mark'> {
  readonly close: boolean;
  readonly body: string;
}

const inRun = (runUrl: string | undefined): string => (runUrl === undefined ? '' : ` in ${runUrl}`);

const stillRed = (replay: Replay, runUrl: string | undefined): string => {
  const { suite, file, red, orders } = replay;
  return [
    `${SAW_FAIL}${inRun(runUrl)}, on its file alone under a seed recorded here. In each of that run's ${orders.length} shuffled orders of \`${suite}\` it passed.`,
    '',
    orderTable(red.map(({ seed }) => ({ suite, round: 'replay', seed }))),
    '',
    fence('sh', red.map(({ seed }) => fileAloneCommand(suite, file, seed)).join('\n')),
    '',
    'What its failure said:',
    fence('text', issueExcerpt(red[0]?.excerpt ?? '')),
  ].join('\n');
};

const allGreen = (replay: Replay, runUrl: string | undefined, hunt: number | undefined): string => {
  const { suite, orders, recorded, passedBefore } = replay;
  return [
    `${passedBefore ? '`flake-hunt` closes this.' : sawPass(hunt)} It ran${inRun(runUrl)} and passed in each of the ${orders.length} shuffled orders of \`${suite}\`, and its file alone passed it under each seed recorded here (${recorded.join(', ')}).`,
    '',
    orderTable(orders),
    '',
    passedBefore
      ? 'The hunt before this one passed it as well, and two in a row close an issue. It is evidence and no proof: a later failure of this test reopens this issue.'
      : 'The next hunt closes this issue if it passes it as well and this is still the last comment here. Else the two start again.',
  ].join('\n');
};

/** What a hunt says on the open issues it replayed. */
export const answersTo = (
  replays: readonly Replay[],
  runUrl: string | undefined,
  hunt?: number,
): readonly Answer[] =>
  replays.flatMap((replay): readonly Answer[] => {
    const { number, title, mark, passedBefore, red, unread } = replay;
    const to = { number, title, mark };
    if (red.length > 0) return [{ ...to, close: false, body: stillRed(replay, runUrl) }];
    // A recorded seed nobody could replay is a question left open, and the issue with it.
    if (unread.length > 0) return [];
    return [{ ...to, close: passedBefore, body: allGreen(replay, runUrl, hunt) }];
  });
