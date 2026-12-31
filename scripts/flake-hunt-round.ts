// One flake-hunt round: `x test <suite>` with Bun shuffling file and test order from a recorded
// seed, read back into the failing tests, the seed and the exact rerun line. Bun's own
// `--randomize --seed` does the shuffle (Bun 1.4: file order AND test order, reproducible per
// seed), so no file list is reordered here and the suite is the one the gate selects. A round says
// whether it got to its end: only one that did is proof that a test not named in it passed.

import { ANSI, type FailedTest } from './flake-hunt-parse';
import { jsonDocument } from './lib/health-narrow';
import { issueFailures, issueFinding, issueTail } from './lib/issue-text';
import type { Finding } from './lib/log';
import type { RunResult } from './lib/run';
import { run } from './lib/run';

export const HUNT_SUITES = ['unit', 'live'] as const;
export type HuntSuite = (typeof HUNT_SUITES)[number];
/** The rounds of each suite in one hunt: `flake-hunt.yml`'s matrix. */
export const HUNT_ROUNDS = [1, 2, 3, 4] as const;

/** A whole round of the slowest suite on one free runner, measured ~15 min; this is a hang. */
const ROUND_TIMEOUT_MS = 50 * 60_000;
/** What an unnamed red round quotes: the end of the output, where Bun and `x` say why. */
const TAIL_LINES = 40;
const MAX_SEED = 4_294_967_295;

/** One round's answer, the document the filing step reads back. */
export interface RoundDoc {
  readonly suite: HuntSuite;
  readonly seed: number;
  readonly round: number;
  readonly ok: boolean;
  /** Every file of the suite ran to its end: a test this round does not name did not fail in it. */
  readonly complete: boolean;
  readonly failures: readonly FailedTest[];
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

/** `x test`'s reproduce line made pasteable at the repo root; live needs the services' URLs. */
export function rerunCommand(
  suite: HuntSuite,
  seed: number,
  reproduce: string | undefined,
): string {
  const x = reproduce?.startsWith('x ')
    ? `bun run x -- ${reproduce.slice(2)}`
    : `bun run x -- test ${suite} -- --randomize --seed=${seed}`;
  return suite === 'live' ? `set -a; . docker/test-services.env; set +a; ${x}` : x;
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

/** Bun's last line of a process, `Ran 4 tests across 3 files.`: the files it got through. */
const CLOSING = /^Ran \d+ tests? across (\d+) files?\./gm;
/** Bun's line for a file whose worker died: the tests after it in that file never ran. */
const CRASHED = /\(worker crashed: /;

/**
 * Whether a red run reached the end of its suite: its processes closed over every file it selected,
 * none said a file never ran, and no worker died. A count that is not there is no proof.
 */
const reachedTheEnd = (
  steps: readonly (Record<string, unknown> | undefined)[],
  files: unknown,
): boolean => {
  const printed = steps.map((step) => (typeof step?.['output'] === 'string' ? step['output'] : ''));
  const closed = printed
    .flatMap((text) => [...text.replace(ANSI, '').matchAll(CLOSING)])
    .reduce((sum, [, count]) => sum + Number(count), 0);
  return (
    typeof files === 'number' &&
    files > 0 &&
    closed >= files &&
    steps.every((step) => step?.['neverRan'] === undefined) &&
    !printed.some((text) => CRASHED.test(text))
  );
};

const isSuite = (value: unknown): value is HuntSuite => HUNT_SUITES.some((one) => one === value);

const holds = (value: unknown, keys: readonly string[], type: 'string' | 'number'): boolean =>
  keys.every((key) => typeof rec(value)?.[key] === type);
const isRound = (value: unknown): value is RoundDoc => {
  const { suite, failures, findings } = rec(value) ?? {};
  return (
    isSuite(suite) &&
    holds(value, ['seed', 'round'], 'number') &&
    holds(value, ['rerun', 'tail'], 'string') &&
    Array.isArray(failures) &&
    failures.every((one) => holds(one, ['file', 'test', 'excerpt'], 'string')) &&
    Array.isArray(findings) &&
    findings.every((one) => holds(one, ['code', 'cause'], 'string'))
  );
};

/** A round's `--json` document read back: its `data` is the RoundDoc `run` wrote, or it is none. */
export function roundFrom(text: string): RoundDoc | undefined {
  const data = rec(jsonDocument(text))?.['data'];
  return isRound(data) ? data : undefined;
}

const runner: Runner = (command, cwd) => run(command, { cwd, timeoutMs: ROUND_TIMEOUT_MS });

export async function huntRound(input: {
  readonly root: string;
  readonly suite: HuntSuite;
  readonly seed: number;
  readonly round: number;
  readonly runner?: Runner;
}): Promise<RoundDoc> {
  const { suite, seed, round } = input;
  const command = ['bun', 'run', 'packages/cli/src/bin.ts', 'test', suite, '--json'];
  const spawned = await (input.runner ?? runner)(
    [...command, '--', '--randomize', `--seed=${seed}`],
    input.root,
  );
  const tail = issueTail(spawned.output, TAIL_LINES);
  const doc = rec(jsonDocument(spawned.output));
  if (doc === undefined || typeof doc['ok'] !== 'boolean') {
    const unreadable: Finding = {
      code: 'X_FLAKE_HUNT_UNREADABLE',
      cause: `x test ${suite} exited ${spawned.code ?? 'at its deadline'} and printed no --json document`,
      fix: rerunCommand(suite, seed, undefined),
    };
    const rerun = rerunCommand(suite, seed, undefined);
    const nothing = { ok: false, complete: false, failures: [], findings: [unreadable] };
    return { suite, seed, round, ...nothing, rerun, tail };
  }
  const steps = list(doc['steps']).map(rec);
  const output = steps.map((step) => (step?.['ok'] === false ? step['output'] : undefined));
  const data = rec(doc['data']);
  const reproduce = data?.['reproduce'];
  const ok = doc['ok'] && spawned.ok;
  return {
    suite,
    seed,
    round,
    ok,
    complete: ok || reachedTheEnd(steps, data?.['files']),
    failures: output.flatMap((text) =>
      typeof text === 'string' ? issueFailures(text, input.root) : [],
    ),
    findings: [
      ...list(doc['findings']).flatMap(findingOf),
      ...steps.flatMap((step) => list(step?.['findings']).flatMap(findingOf)),
    ],
    rerun: rerunCommand(suite, seed, typeof reproduce === 'string' ? reproduce : undefined),
    tail,
  };
}
