// One flake-hunt round: `x test <suite>` with Bun shuffling file and test order from a recorded
// seed, read back into the tests that failed and that passed, the seed and the exact rerun line.
// Bun's own `--randomize --seed` does the shuffle (Bun 1.4: file order AND test order, reproducible
// per seed), so no file list is reordered here and the suite is the one the gate selects.

import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { isFixShellSafe } from '../packages/core/src/error-render';
import type { FailedTest } from './flake-hunt-parse';
import { type PassedFile, type RoundReports, readReports } from './flake-hunt-reports';
import { jsonDocument } from './lib/health-narrow';
import { issueFailures, issueFinding, issueTail } from './lib/issue-text';
import type { Finding } from './lib/log';
import type { RunResult } from './lib/run';
import { run } from './lib/run';

export const HUNT_SUITES = ['unit', 'live'] as const;
export type HuntSuite = (typeof HUNT_SUITES)[number];
export const isSuite = (value: unknown): value is HuntSuite =>
  HUNT_SUITES.some((suite) => suite === value);

/** A whole round of the slowest suite on one free runner, measured ~15 min; this is a hang. */
const ROUND_TIMEOUT_MS = 50 * 60_000;
/** What an unnamed red round quotes: the end of the output, where Bun and `x` say why. */
const TAIL_LINES = 40;
const MAX_SEED = 4_294_967_295;
/** The code of a round whose `x test` answered nothing a script can read. */
export const UNREADABLE = 'X_FLAKE_HUNT_UNREADABLE';

/** One round's answer, the document the filing step reads back. */
export interface RoundDoc {
  readonly suite: HuntSuite;
  readonly seed: number;
  readonly round: number;
  readonly ok: boolean;
  readonly failures: readonly FailedTest[];
  /** The tests a report says ran and passed: what an open issue is closed on. */
  readonly passed: readonly PassedFile[];
  readonly findings: readonly Finding[];
  /** The command that replays this round in this order. */
  readonly rerun: string;
  /** The output's last lines, for a red round that named no test. */
  readonly tail: string;
}

export type Runner = (command: readonly string[], cwd: string) => Promise<RunResult>;

export const isSeed = (value: number): boolean =>
  Number.isInteger(value) && value >= 1 && value <= MAX_SEED;

/**
 * A fresh seed for a round nobody asked to replay: a uniform draw over 1..MAX_SEED. The seeds are
 * exactly the non-zero u32s, so a zero is redrawn — never folded in with a modulo, which biases.
 */
export function randomSeed(
  draw: () => number = () => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0,
): number {
  for (;;) {
    const value = draw();
    if (isSeed(value)) return value;
  }
}

const LIVE_ENV = 'set -a; . docker/test-services.env; set +a; ';

/** `x test`'s reproduce line made pasteable at the repo root; live needs the services' URLs. */
export function rerunCommand(
  suite: HuntSuite,
  seed: number,
  reproduce: string | undefined,
): string {
  const x = reproduce?.startsWith('x ')
    ? `bun run x -- ${reproduce.slice(2)}`
    : `bun run x -- test ${suite} -- --randomize --seed=${seed}`;
  return suite === 'live' ? `${LIVE_ENV}${x}` : x;
}

/**
 * One file alone under a round's seed: the order inside of it, without the order across files. The
 * path came off a test's output: pasted only when a shell reads it as one word (`renderFixShellArg`'s
 * rule; `./` keeps it a path to `bun test`, never a filter).
 */
export function fileAloneCommand(suite: HuntSuite, file: string, seed: number): string {
  const env = suite === 'live' ? LIVE_ENV : '';
  const path = isFixShellSafe(file) ? `./${file}` : '<the failing test file>';
  return `${env}bun test ${path} --randomize --seed=${seed}`;
}

const rec = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const findingOf = (value: unknown): Finding[] => {
  const one = rec(value);
  const [code, cause, fix] = [one?.['code'], one?.['cause'], one?.['fix']];
  return typeof code === 'string' && typeof cause === 'string' && typeof fix === 'string'
    ? [issueFinding({ code, cause, fix })]
    : [];
};

const runner: Runner = (command, cwd) => run(command, { cwd, timeoutMs: ROUND_TIMEOUT_MS });

/**
 * The failures the reports hold, and those the console alone names, of a process that left none. Such a
 * one counts though another process reports a pass of that name: one of the two did fail.
 */
const failuresOf = (
  { failures }: RoundReports,
  output: readonly string[],
): readonly FailedTest[] => [
  ...failures,
  ...output
    .flatMap(issueFailures)
    .filter(({ file, test }) => !failures.some((one) => one.file === file && one.test === test)),
];

export async function huntRound(input: {
  readonly root: string;
  readonly suite: HuntSuite;
  readonly seed: number;
  readonly round: number;
  readonly runner?: Runner;
}): Promise<RoundDoc> {
  const { suite, seed, round } = input;
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-flake-hunt-'));
  try {
    const child = ['bun', 'run', 'scripts/flake-hunt-x-test.ts', dir, 'test', suite, '--json'];
    const spawned = await (input.runner ?? runner)(
      [...child, '--', '--randomize', `--seed=${seed}`],
      input.root,
    );
    return docOf({ suite, seed, round }, spawned, await readReports(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function docOf(
  asked: Pick<RoundDoc, 'suite' | 'seed' | 'round'>,
  spawned: RunResult,
  reports: RoundReports,
): RoundDoc {
  const { suite, seed } = asked;
  const { passed } = reports;
  const tail = issueTail(spawned.output, TAIL_LINES);
  const doc = rec(jsonDocument(spawned.output));
  if (doc === undefined || typeof doc['ok'] !== 'boolean') {
    const rerun = rerunCommand(suite, seed, undefined);
    const unreadable: Finding = {
      code: UNREADABLE,
      cause: `x test ${suite} exited ${spawned.code ?? 'at its deadline'} and printed no --json document`,
      fix: rerun,
    };
    const failures = failuresOf(reports, [spawned.output]);
    return { ...asked, ok: false, failures, passed, findings: [unreadable], rerun, tail };
  }
  const steps = list(doc['steps']).map(rec);
  const output = steps.map((step) => (step?.['ok'] === false ? step['output'] : undefined));
  const reproduce = rec(doc['data'])?.['reproduce'];
  return {
    ...asked,
    ok: doc['ok'] && spawned.ok,
    failures: failuresOf(
      reports,
      output.filter((text) => typeof text === 'string'),
    ),
    passed,
    findings: [
      ...list(doc['findings']).flatMap(findingOf),
      ...steps.flatMap((step) => list(step?.['findings']).flatMap(findingOf)),
    ],
    rerun: rerunCommand(suite, seed, typeof reproduce === 'string' ? reproduce : undefined),
    tail,
  };
}
