// The open flake issues a hunt may have an answer for: each whose test ran and passed in every round
// of its suite. Each one's file is run alone under every seed the issue records, which is the one order
// of an older tree that can still be asked for. A test that was renamed, deleted or skipped passed
// nowhere, so its issue is left as it is; and so is one whose title was cut short, for it does not say
// which test it is about.

import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { historyOf, type IssueHistory, type Order } from './flake-hunt-close';
import { testNamedBy, testTitle } from './flake-hunt-file';
import { type OpenIssue, openIssues, type ReadIssue, readIssue } from './flake-hunt-issue';
import { type RoundReports, readReports } from './flake-hunt-reports';
import { HUNT_SUITES, type HuntSuite, type RoundDoc } from './flake-hunt-round';
import type { Gh } from './lib/issue-ledger';
import type { Finding } from './lib/log';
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
  /** What the issue said when it was read: it is answered only while it says the same. */
  readonly mark: string;
  readonly suite: HuntSuite;
  readonly file: string;
  readonly test: string;
  readonly orders: readonly Order[];
  /** The recorded seeds the file alone is still red under, and what the failure said. */
  readonly red: readonly { readonly seed: number; readonly excerpt: string }[];
  /** The ones with no answer: out of time, or a run in which the test did not get to its end. */
  readonly unread: readonly number[];
}

/** What a hunt found out, and each open issue `gh` did not show it. */
export interface Replayed {
  readonly replays: readonly Replay[];
  readonly findings: readonly Finding[];
}

export type FileRunner = (
  command: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
) => Promise<RunResult>;

interface Candidate extends Pick<Replay, 'number' | 'title' | 'suite' | 'file' | 'test'> {
  readonly orders: readonly Order[];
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

/** The job's token is for `gh` alone: no test is handed it. */
const withoutToken = (): Readonly<Record<string, string | undefined>> => ({
  ...Bun.env,
  GH_TOKEN: undefined,
  GITHUB_TOKEN: undefined,
});

const spawn: FileRunner = (command, cwd, env) =>
  run(command, { cwd, env, timeoutMs: FILE_TIMEOUT_MS });

/**
 * What a file alone did under `seed`. One that exited red passed nothing: Bun blames what a test throws
 * after its end on whichever test runs by then, so the pass beside a failure may be the cause of it.
 */
async function runAlone(
  file: string,
  seed: number,
  root: string,
  runner: FileRunner,
): Promise<RoundReports> {
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-flake-replay-'));
  try {
    const report = ['--reporter=junit', '--reporter-junit-suites=flat'];
    const { ok } = await runner(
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
    const reports = await readReports(dir);
    return ok ? reports : { ...reports, passed: [] };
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
}): Promise<Replayed> {
  const { root, rounds, gh, runner = spawn, now = () => performance.now() } = input;
  const until = now() + BUDGET_MS;
  const ran = new Map<string, RoundReports>();
  const replays: Replay[] = [];
  const findings: Finding[] = [];
  for (const candidate of candidatesIn(rounds, await openIssues(root, gh))) {
    const { file, test } = candidate;
    let read: ReadIssue | undefined;
    try {
      read = await readIssue(candidate.number, root, gh);
    } catch (cause) {
      // One that `gh` does not show costs the hunt that one issue, never the replays of the others.
      if (!(cause instanceof ScriptError)) throw cause;
      findings.push(cause.toFinding());
    }
    // Listed before the seeds of the issues ahead of it ran: by now it may be closed, or a person's.
    if (!read?.open) continue;
    const { body, comments, mark } = read;
    const history = historyOf(body, comments, input.hunt);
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
    if (history.recorded.length > 0) replays.push({ ...candidate, ...history, mark, red, unread });
  }
  return { replays, findings };
}
