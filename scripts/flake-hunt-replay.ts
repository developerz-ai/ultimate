// The open flake issues a hunt may have an answer for: each whose test ran and passed in every round
// of its suite. Each one's file is run alone under every seed the issue records, which is the one order
// of an older tree that can still be asked for. A test that was renamed, deleted or skipped passed
// nowhere, so its issue is left as it is; and so is one whose title was cut short, for it does not say
// which test it is about.

import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { historyOf, type IssueHistory, type Order } from './flake-hunt-close';
import { LABEL, testNamedBy, testTitle } from './flake-hunt-file';
import { type RoundReports, readReports } from './flake-hunt-reports';
import { HUNT_SUITES, type HuntSuite, type RoundDoc } from './flake-hunt-round';
import { jsonDocument } from './lib/health-narrow';
import type { Gh } from './lib/issue-ledger';
import { type RunResult, run } from './lib/run';
import { ScriptError } from './lib/script-error';

/** Different orders a suite has to have been read in: a lost round, or one seed replayed in all, is not that. */
export const ORDERS_ASKED = 4;
/** One file alone: the slowest of either suite takes two minutes in the gate (`test-weights.json`). */
const FILE_TIMEOUT_MS = 5 * 60_000;
/** All of them, under the job's own 30: a seed not reached leaves its issue open until the next hunt. */
const BUDGET_MS = 20 * 60_000;

/** One open issue: its test, the orders it passed in, and what its recorded seeds did. */
export interface Replay extends IssueHistory {
  readonly number: number;
  readonly title: string;
  readonly suite: HuntSuite;
  readonly file: string;
  readonly test: string;
  readonly orders: readonly Order[];
  /** The recorded seeds the file alone is still red under, and what the failure said. */
  readonly red: readonly { readonly seed: number; readonly excerpt: string }[];
  /** The ones with no answer: out of time, or a run in which the test did not get to its end. */
  readonly unread: readonly number[];
}

export type FileRunner = (
  command: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
) => Promise<RunResult>;

interface Candidate extends Pick<Replay, 'number' | 'title' | 'suite' | 'file' | 'test'> {
  readonly orders: readonly Order[];
}

interface OpenIssue {
  readonly number: number;
  readonly title: string;
}

/** The test of `round` that `title` names in full, when it passed. */
function passedAs(round: RoundDoc, title: string): { file: string; test: string } | undefined {
  if (round.failures.some(({ file, test }) => testTitle(file, test) === title)) return undefined;
  for (const { file, tests } of round.passed) {
    const test = testNamedBy(title, file);
    if (test !== undefined && tests.includes(test)) return { file, test };
  }
  return undefined;
}

/** The open issues whose test ran and passed in each of this hunt's orders of its suite. */
export function candidatesIn(
  rounds: readonly RoundDoc[],
  issues: readonly OpenIssue[],
): readonly Candidate[] {
  return HUNT_SUITES.flatMap((suite) => {
    const own = rounds.filter((round) => round.suite === suite);
    const orders = own.map(({ round, seed }) => ({ suite, round, seed }));
    if (new Set(orders.map(({ seed }) => seed)).size < ORDERS_ASKED) return [];
    return issues.flatMap((issue): Candidate[] => {
      const found = own.map((round) => passedAs(round, issue.title));
      const [first] = found;
      if (first === undefined || found.includes(undefined)) return [];
      return [{ number: issue.number, title: issue.title, suite, ...first, orders }];
    });
  });
}

const refused = (what: string, result: RunResult): ScriptError =>
  new ScriptError({
    code: 'X_FLAKE_HUNT_FILE_FAILED',
    cause: `gh could not ${what}: ${result.output.replace(/\s+/g, ' ').trim().slice(0, 500) || `exit ${result.code}`}`,
    fix: 'gh auth status && bun run scripts/flake-hunt.ts replay <round.json…>',
  });

const rec = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

async function openIssues(root: string, gh: Gh): Promise<readonly OpenIssue[]> {
  const fields = ['--limit', '1000', '--json', 'number,title'];
  const listed = await gh(['issue', 'list', '--label', LABEL, '--state', 'open', ...fields], root);
  const doc = listed.ok ? jsonDocument(listed.output) : undefined;
  if (!Array.isArray(doc)) throw refused(`list the open ${LABEL} issues`, listed);
  return (doc as unknown[])
    .map(rec)
    .flatMap(({ number, title }) =>
      typeof number === 'number' && typeof title === 'string' ? [{ number, title }] : [],
    );
}

/** Read issue by issue: a list gives no more than the first hundred comments of each. */
async function readHistory(
  number: number,
  root: string,
  gh: Gh,
  hunt: number | undefined,
): Promise<IssueHistory> {
  const viewed = await gh(['issue', 'view', String(number), '--json', 'body,comments'], root);
  const doc = rec(viewed.ok ? jsonDocument(viewed.output) : undefined);
  const comments = doc['comments'];
  if (!Array.isArray(comments)) throw refused(`read issue #${number}`, viewed);
  return historyOf(
    text(doc['body']),
    (comments as unknown[])
      .map(rec)
      .map((one) => ({ author: text(rec(one['author'])['login']), body: text(one['body']) })),
    hunt,
  );
}

/** The job's token is for `gh` alone: no test is handed it. */
const withoutToken = (): Readonly<Record<string, string | undefined>> => ({
  ...Bun.env,
  GH_TOKEN: undefined,
  GITHUB_TOKEN: undefined,
});

const spawn: FileRunner = (command, cwd, env) =>
  run(command, { cwd, env, timeoutMs: FILE_TIMEOUT_MS });

async function runAlone(
  file: string,
  seed: number,
  root: string,
  runner: FileRunner,
): Promise<RoundReports> {
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-flake-replay-'));
  try {
    const report = ['--reporter=junit', '--reporter-junit-suites=flat'];
    await runner(
      [
        'bun',
        'test',
        `./${file}`,
        '--randomize',
        `--seed=${seed}`,
        ...report,
        `--reporter-outfile=${join(dir, '1.xml')}`,
      ],
      root,
      withoutToken(),
    );
    return await readReports(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Every candidate with its recorded seeds replayed, each file and seed once whoever asks for it. */
export async function replayOpen(input: {
  readonly root: string;
  readonly rounds: readonly RoundDoc[];
  readonly gh: Gh;
  /** The number of this hunt; without one, no pass of a hunt before it counts. */
  readonly hunt?: number | undefined;
  readonly runner?: FileRunner;
  readonly now?: () => number;
}): Promise<readonly Replay[]> {
  const { root, rounds, gh, runner = spawn, now = () => performance.now() } = input;
  const until = now() + BUDGET_MS;
  const ran = new Map<string, RoundReports>();
  const replays: Replay[] = [];
  for (const candidate of candidatesIn(rounds, await openIssues(root, gh))) {
    const { file, test } = candidate;
    const history = await readHistory(candidate.number, root, gh, input.hunt);
    const red: { seed: number; excerpt: string }[] = [];
    const unread: number[] = [];
    for (const seed of history.recorded) {
      const key = `${file}\n${seed}`;
      const said =
        ran.get(key) ?? (now() < until ? await runAlone(file, seed, root, runner) : undefined);
      if (said !== undefined) ran.set(key, said);
      const failed = said?.failures.find((one) => one.file === file && one.test === test);
      if (failed !== undefined) red.push({ seed, excerpt: failed.excerpt });
      else if (!said?.passed.some((one) => one.file === file && one.tests.includes(test)))
        unread.push(seed);
    }
    // Filed by hand: nothing on it says how the test failed, so nothing here can answer it.
    if (history.recorded.length > 0) replays.push({ ...candidate, ...history, red, unread });
  }
  return replays;
}
