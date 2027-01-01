// When an open flake issue has had its answer. A hunt's four orders are few: over 24 hunts a test that
// had failed stayed quiet for up to 8 orders and failed again, and a close after 8 was too early for
// one of 67 (docs/history/ci-split.md). So one green hunt is said on the issue, and the orders add up
// over hunts in a row until there are 8; each time the seeds recorded on the issue have to pass as
// well. A hunt that cannot say so, for a lost round or a seed nobody could replay, says nothing, and
// the next one starts from none. What is said there is what the next hunt counts, so its writer and
// reader are here.

import type { Replay } from './flake-hunt-replay';
import { fileAloneCommand, type HuntSuite, isSeed } from './flake-hunt-round';
import { fence, type IssuePlan } from './lib/issue-ledger';
import { issueExcerpt } from './lib/issue-text';

/** Shuffled orders of its whole suite a test has to pass in, since it last failed. */
export const ORDERS_TO_CLOSE = 8;

/** How each comment begins. `SAW_FAIL` is on every issue filed since the hunt began. */
export const SAW_FAIL = '`flake-hunt` saw this fail';
const SAW_PASS = '`flake-hunt` saw this pass';
const CLOSES = '`flake-hunt` closes this';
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

/** The hunt a pass is of, as its first line says it. */
const HUNT = /^.* \(hunt (\d+)\)\./;
/** Whether hunt `next` came right after `last`, or is that hunt run again. */
const inARow = (last: number | undefined, next: number | undefined): boolean =>
  last !== undefined && (next === last || next === last + 1);

export interface IssueHistory {
  /** Every seed the test failed under. */
  readonly recorded: readonly number[];
  /** The seeds of the orders it passed in, in each hunt up to this one since it failed or was closed. */
  readonly passedSince: readonly number[];
}

/**
 * What an issue says of its test, oldest first. A failure counts whoever wrote it, for it can only
 * keep the issue open. A close starts the count again: who reopened it knows something the count does not.
 * So does a hunt that is missing between two passes, or between the last of them and `hunt`, this one.
 */
export function historyOf(
  body: string,
  comments: readonly { readonly author: string; readonly body: string }[],
  hunt?: number,
): IssueHistory {
  const recorded = new Set<number>(seedsIn(body));
  let passedSince: readonly number[] = [];
  let last: number | undefined;
  for (const said of comments) {
    if (said.body.startsWith(SAW_FAIL)) {
      for (const seed of seedsIn(said.body)) recorded.add(seed);
      passedSince = [];
    } else if (said.author === BOT && said.body.startsWith(CLOSES)) passedSince = [];
    else if (said.author === BOT && said.body.startsWith(SAW_PASS)) {
      const at = HUNT.exec(said.body)?.[1];
      const of = at === undefined ? undefined : Number(at);
      passedSince = [...(inARow(last, of) ? passedSince : []), ...seedsIn(said.body)];
      last = of;
    }
  }
  return { recorded: [...recorded], passedSince: inARow(last, hunt) ? passedSince : [] };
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

/** The open issues a hunt answers: those whose count is full, and those it has news for. */
export function answersTo(
  replays: readonly Replay[],
  runUrl: string | undefined,
  hunt?: number,
): { readonly resolved: readonly IssuePlan[]; readonly noted: readonly IssuePlan[] } {
  const resolved: IssuePlan[] = [];
  const noted: IssuePlan[] = [];
  for (const replay of replays) {
    const { title, suite, orders, recorded, passedSince, red, unread } = replay;
    if (red.length > 0) noted.push({ title, body: stillRed(replay, runUrl) });
    // A recorded seed nobody could replay is a question left open, and the issue with it.
    if (red.length > 0 || unread.length > 0) continue;
    const count = new Set([...passedSince, ...orders.map(({ seed }) => seed)]).size;
    const shown = `It ran and passed in each of the ${orders.length} shuffled orders of \`${suite}\`, and its file alone passed it under each seed recorded here (${recorded.join(', ')}).`;
    const close = count >= ORDERS_TO_CLOSE;
    const body = [
      `${close ? CLOSES : SAW_PASS}${inRun(runUrl)}${hunt === undefined ? '' : ` (hunt ${hunt})`}. ${shown}`,
      '',
      orderTable(orders),
      '',
      close
        ? `That makes ${count} orders since it last failed, and ${ORDERS_TO_CLOSE} close an issue. It is evidence and no proof: a later failure of this test reopens this issue.`
        : `That makes ${count} of the ${ORDERS_TO_CLOSE} orders since it last failed that close this issue. A failure starts the count again, and so does a hunt that cannot say this.`,
    ].join('\n');
    (close ? resolved : noted).push({ title, body });
  }
  return { resolved, noted };
}
