// What the simulator's suites call: run seeds against a store, judge each, compare it with memory,
// and fail with everything a reader needs — the promise broken, the smallest program that still
// breaks it, its last calls, and one line that replays it.

import { expect } from 'bun:test';
import type { SimHistory } from './sim-history-fixture';
import { judgeSimHistory } from './sim-oracle-fixture';
import type { SimProgram } from './sim-program-fixture';
import { simProgram } from './sim-program-fixture';
import { SIM_RULES, type SimRuleName, type SimViolation } from './sim-rules-fixture';
import { runSimProgram } from './sim-run-fixture';
import { shrinkSimProgram } from './sim-shrink-fixture';
import type { SimStore } from './sim-store-fixture';
import { memorySimStore } from './sim-store-fixture';
import { SIM_EPOCH_MS } from './sim-time-fixture';

/** A program written out by a failure, run instead of the seeds. */
export const SIM_PROGRAM_ENV = 'JOBS_SIM_PROGRAM';
/** One seed, run instead of the list. */
export const SIM_SEED_ENV = 'JOBS_SIM_SEED';
/** Seconds to spend on seeds nobody has run. Unset, no hunt. */
export const SIM_HUNT_ENV = 'JOBS_SIM_HUNT';

const LAST_CALLS = 25;

export const seedsFrom = (first: number, count: number): readonly number[] =>
  Array.from({ length: count }, (_, index) => first + index);

/** Seeds that walk into a bug this package shipped until 2026-12, each caught with it put back. */
export const SIM_BUG_SEEDS: readonly number[] = [
  4, 5, 7, 11, 18, 49, 56, 57, 72,
  // The job's `timeout` passes while its limiter is still being asked.
  1277774977,
  // More lapsed leases than free slots: Redis handed out the one that ended first.
  171456068,
];
/** Seeds that cancel a run while it owes an undo: one in two hundred does. */
export const SIM_CANCEL_SEEDS: readonly number[] = [383, 926, 1043, 1059, 1182, 1609, 2478, 3047];

/** The programs a suite runs: its own seeds, or the one the environment asks to replay. */
export function simPrograms(
  seeds: readonly number[],
  adapt: (program: SimProgram) => SimProgram = (program) => program,
): readonly SimProgram[] {
  const written = Bun.env[SIM_PROGRAM_ENV];
  if (written !== undefined && written !== '') return [JSON.parse(written) as SimProgram];
  const seed = Bun.env[SIM_SEED_ENV];
  if (seed !== undefined && seed !== '') return [adapt(simProgram(Number(seed)))];
  return seeds.map((one) => adapt(simProgram(one)));
}

export interface SimFinding {
  readonly rule: SimRuleName | 'drivers-differ';
  readonly detail: string;
  readonly history: SimHistory;
}

const CLAIM = / claim -> (?:row|buried)/;
const dues = (line: string): string => (line.match(/ due \d+/g) ?? []).sort().join();

/**
 * Two claims by one worker of different rows due at one instant, as the rows of one `enqueueMany`
 * are: "the earliest `runAt` first" says nothing of which. From there on the runs are two schedules.
 */
const tied = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  CLAIM.test(a) &&
  a.split(' ', 2).join() === b.split(' ', 2).join() &&
  dues(a) === dues(b);

/** Where a store's run first stops reading as memory's: a call answered otherwise, or an ending. */
export function firstDifference(memory: SimHistory, store: SimHistory): string | undefined {
  const length = Math.max(memory.trace.length, store.trace.length);
  for (let at = 0; at < length; at += 1) {
    if (memory.trace[at] === store.trace[at]) continue;
    if (tied(memory.trace[at], store.trace[at])) return undefined;
    return `call ${at}: memory "${memory.trace[at] ?? 'nothing'}", here "${store.trace[at] ?? 'nothing'}"`;
  }
  const [a, b] = [memory, store].map((one) => JSON.stringify(one.endings));
  return a === b ? undefined : `the rows end otherwise: memory ${a}, here ${b}`;
}

/** One program on one store: the first promise it broke, or the first answer memory gives another. */
export async function checkSimProgram(
  program: SimProgram,
  store: SimStore,
  compared: boolean,
): Promise<SimFinding | undefined> {
  const history = await runSimProgram(program, store);
  const [broken]: readonly SimViolation[] = judgeSimHistory(program, history);
  if (broken !== undefined) {
    return { rule: broken.rule, detail: `at ${broken.at} ms, ${broken.detail}`, history };
  }
  if (!compared) return undefined;
  const differs = firstDifference(await runSimProgram(program, memorySimStore), history);
  return differs === undefined
    ? undefined
    : { rule: 'drivers-differ', detail: relative(differs), history };
}

/** Instants as milliseconds into the run. */
const relative = (line: string): string =>
  line.replace(/\b\d{13}\b/g, (at) => String(Number(at) - SIM_EPOCH_MS));

/** The same promise broken, and a run that never ends stuck in the same way. */
const sameFailure = (one: SimFinding | undefined, other: SimFinding): boolean => {
  const way = ({ detail }: SimFinding): string => detail.replace(/\d+/g, '');
  return one?.rule === other.rule && (other.rule !== 'never-ended' || way(one) === way(other));
};

const quoted = (program: SimProgram): string => `'${JSON.stringify(program)}'`;

/** The failure a person reads. `suite` is the file that ran it: the replay line runs it again. */
export async function describeSimFinding(
  program: SimProgram,
  finding: SimFinding,
  { store, compared, suite }: { store: SimStore; compared: boolean; suite: string },
): Promise<string> {
  const smallest = await shrinkSimProgram(program, async (candidate) =>
    sameFailure(await checkSimProgram(candidate, store, compared), finding),
  );
  const last = (await checkSimProgram(smallest, store, compared)) ?? finding;
  const { rule } = finding;
  const promise =
    rule === 'drivers-differ'
      ? 'every driver answers one program the same'
      : `${SIM_RULES[rule].file}: "${SIM_RULES[rule].promise}"`;
  const run = `bun test ./packages/jobs/src/${suite}`;
  return [
    `seed ${program.seed} on ${store.name}: ${rule}, ${finding.detail}`,
    `promised in ${promise}`,
    `replay: ${SIM_SEED_ENV}=${program.seed} ${run}`,
    `smallest program that still does it: ${last.detail}`,
    `replay: ${SIM_PROGRAM_ENV}=${quoted(smallest)} ${run}`,
    `its last ${LAST_CALLS} calls:`,
    ...last.history.trace.slice(-LAST_CALLS).map((line) => `  ${relative(line)}`),
  ].join('\n');
}

/** Every program holds every promise, and reads as it does on memory when `compared`. */
export async function expectSimHolds(
  programs: readonly SimProgram[],
  on: { readonly store: SimStore; readonly compared: boolean; readonly suite: string },
): Promise<void> {
  for (const program of programs) {
    const finding = await checkSimProgram(program, on.store, on.compared);
    if (finding === undefined) continue;
    expect.unreachable(await describeSimFinding(program, finding, on));
  }
}

/** Seconds the environment allows a hunt, `0` when it asks for none. */
export function simHuntSeconds(): number {
  const seconds = Number(Bun.env[SIM_HUNT_ENV] ?? '');
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/**
 * Seeds nobody has run, until the time is up: every distinct promise broken, each with its replay.
 * On the process's monotonic clock and crypto's randomness, since a test's own are frozen.
 */
export async function huntSimSeeds(
  on: { readonly store: SimStore; readonly compared: boolean; readonly suite: string },
  adapt: (program: SimProgram) => SimProgram = (program) => program,
): Promise<{ readonly seeds: number; readonly findings: readonly string[] }> {
  const until = performance.now() + simHuntSeconds() * 1_000;
  const [first = 1] = crypto.getRandomValues(new Uint32Array(1));
  const findings = new Map<string, string>();
  let seeds = 0;
  while (performance.now() < until) {
    const program = adapt(simProgram(first + seeds));
    seeds += 1;
    const finding = await checkSimProgram(program, on.store, on.compared);
    if (finding === undefined || findings.has(finding.rule)) continue;
    findings.set(finding.rule, await describeSimFinding(program, finding, on));
  }
  // Nobody hunts unattended: the one line that says how far it got.
  process.stderr.write(
    `hunt: ${seeds} seeds from ${first} on ${on.store.name}, ${findings.size} promises broken\n`,
  );
  return { seeds, findings: [...findings.values()] };
}
