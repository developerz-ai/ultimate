// What one test worker costs, MEASURED: each run samples its `bun test` workers' resident peaks and
// keeps the newest per suite beside the machine ledger, and the planner divides by their p95. Until
// a suite has enough of them, `WORKER_BYTES` (the documented table) is the figure.

// why: Bun ships no synchronous directory, rename or realpath primitive; a record is a few bytes.
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { allocatedWorkerPlan, budgetReadings, memoryBudget } from './concurrency-budget';
import { heavyState } from './heavy';
import type { HeavyEnv } from './heavy-env';
import type { ProcessTable, Repeat } from './process-tree';
import { childPeaks, readProcessTable, unrefRepeat } from './process-tree';
import type { PlanInput, WorkerPlan } from './test-workers';
import { ISOLATED_WORKER_BYTES, WORKER_BYTES } from './test-workers';

/** Under the ledger's directory: one directory per suite, one file per batch that recorded. */
export const WORKER_PEAKS_DIR = 'worker-peaks';
/** The newest this many peaks per suite: a handful of runs, so a heavier corpus shows within days. */
export const KEPT_PEAKS = 64;
/** Fewer than this plans on the default: one batch of four workers, never one lucky process. */
export const MIN_PEAKS = 4;
/** How often a running batch's workers are read. A worker's peak lasts seconds, not milliseconds. */
export const SAMPLE_MS = 500;

const ISOLATED_SUFFIX = ':isolate';

/** Nearest-rank: the smallest value at or above 95% of the sorted samples. */
export const p95 = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
};

const projectOf = (root: string): string => {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // A root that does not resolve keys by its spelling: still one key per checkout.
  }
  return Bun.hash(real).toString(36);
};

/**
 * One store key per project, suite and mode. The ledger's directory is the machine's, shared by
 * every checkout on it: a light suite in one project must never stand in for a heavy one in
 * another, and an isolated worker re-evaluates its module graph per file.
 */
export const suiteKey = (root: string, type: string | undefined, isolate: boolean): string =>
  `${projectOf(root)}:${type ?? 'all'}${isolate ? ISOLATED_SUFFIX : ''}`;

/** The planning figure for `suite`: the measured p95, or the mode's default until there are enough. */
export const perWorkerBytes = (suite: string, peaks: readonly number[]): number => {
  if (peaks.length >= MIN_PEAKS) return p95(peaks);
  return suite.endsWith(ISOLATED_SUFFIX) ? ISOLATED_WORKER_BYTES : WORKER_BYTES;
};

/** Where `suite`'s records live under the ledger directory `dir`. */
export const suiteDir = (dir: string, suite: string): string =>
  `${dir}/${WORKER_PEAKS_DIR}/${encodeURIComponent(suite)}`;

/**
 * A record's name opens with this: microseconds since the epoch, zero-padded, from the monotonic
 * clock, so one process's records sort in the order they were written, however fast.
 */
const stamp = (): string =>
  String(Math.floor((performance.timeOrigin + performance.now()) * 1000)).padStart(18, '0');

/**
 * Published record files, newest first: each name opens with its stamp. A dot-prefixed name is a
 * writer's staging file, not yet renamed in: never read, and never another writer's to prune.
 */
const records = (dir: string): readonly string[] => {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .sort()
      .reverse();
  } catch {
    return [];
  }
};

/** A suite whose newest record is older than this is a checkout that is gone: its records go. */
export const STALE_SUITE_DAYS = 60;

/** The stamp a record name opens with, microseconds; 0 for a name that has none. */
const stampOf = (name: string): number => Number(/^(\d{18})-/.exec(name)?.[1] ?? 0);

/**
 * Every suite whose newest record is past `STALE_SUITE_DAYS` loses the records this scan saw, never
 * the directory wholesale: a writer publishing a fresh record into it meanwhile keeps that record.
 * The directory goes only once empty.
 */
const pruneStaleSuites = (dir: string, nowMicros: number): void => {
  const root = `${dir}/${WORKER_PEAKS_DIR}`;
  let suites: readonly string[] = [];
  try {
    suites = readdirSync(root);
  } catch {
    return;
  }
  const horizon = nowMicros - STALE_SUITE_DAYS * 86_400_000_000;
  for (const suite of suites) {
    const at = `${root}/${suite}`;
    const seen = records(at);
    if (seen[0] === undefined || stampOf(seen[0]) >= horizon) continue;
    for (const name of seen) rmSync(`${at}/${name}`, { force: true });
    try {
      rmdirSync(at);
    } catch {
      // Not empty: a fresh record or a writer's staging file arrived meanwhile, and stays.
    }
  }
};

const peaksIn = (path: string): readonly number[] => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed)
      ? parsed.filter(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value > 0,
        )
      : [];
  } catch {
    // A record half-written by a killed process, or corrupt: skipped, never fatal.
    return [];
  }
};

/** `suite`'s newest `KEPT_PEAKS` peaks; none when it has no records. */
export function readSuitePeaks(dir: string, suite: string): readonly number[] {
  const at = suiteDir(dir, suite);
  const peaks: number[] = [];
  for (const name of records(at)) {
    if (peaks.length >= KEPT_PEAKS) break;
    peaks.push(...peaksIn(`${at}/${name}`));
  }
  return peaks.slice(0, KEPT_PEAKS);
}

/**
 * One batch's peaks as a record of its own: written whole under a unique name, then renamed in.
 * Two batches releasing at once write two files, so neither can drop the other's samples — the
 * read-modify-write of a shared file did. Synchronous: done before the lease is released. Records
 * past the newest `KEPT_PEAKS` are removed; one already removed by another writer is no error.
 */
export function recordWorkerPeaks(dir: string, suite: string, peaks: readonly number[]): void {
  if (peaks.length === 0) return;
  const at = suiteDir(dir, suite);
  mkdirSync(at, { recursive: true, mode: 0o700 });
  const name = `${stamp()}-${String(process.pid)}-${crypto.randomUUID()}.json`;
  writeFileSync(`${at}/.${name}`, JSON.stringify(peaks));
  renameSync(`${at}/.${name}`, `${at}/${name}`);
  for (const stale of records(at).slice(KEPT_PEAKS)) rmSync(`${at}/${stale}`, { force: true });
  // The ledger outlives checkouts: a project not run for `STALE_SUITE_DAYS` keeps nothing here.
  pruneStaleSuites(dir, Number(stamp()));
}

/**
 * Samples the direct children of `pid` (Bun's `--parallel` workers) until `stop`, which returns
 * each worker's own resident peak. `read` is injected for a test; an exited worker keeps its peak.
 */
export function watchWorkers(
  pid: number,
  read: () => ProcessTable = () => readProcessTable(),
  repeat: Repeat = unrefRepeat,
): () => readonly number[] {
  const peaks = new Map<number, number>();
  const sample = (): void => {
    childPeaks(pid, read(), peaks);
  };
  sample();
  const stop = repeat(sample, SAMPLE_MS);
  return () => {
    stop();
    sample();
    return [...peaks.values()].filter((peak) => peak > 0);
  };
}

/** The ledger's directory where admission applies; none where it is off (CI) or unusable. */
async function ledgerDir(env: HeavyEnv): Promise<string | undefined> {
  try {
    const state = await heavyState({ ...env, ULTIMATE_HEAVY_HOLD: undefined });
    return state.on ? state.dir : undefined;
  } catch {
    // An unusable ledger is said by the ledger itself when the run enters it; the plan defaults.
    return undefined;
  }
}

/** `suite`'s per-worker figure on this machine, whatever the width: measured, or the default. */
export async function suiteWorkerBytes(env: HeavyEnv, suite: string): Promise<number> {
  const dir = await ledgerDir(env);
  return perWorkerBytes(suite, dir === undefined ? [] : readSuitePeaks(dir, suite));
}

/** The plan for `suite`, at its measured per-worker figure: one planner, every parallel step. */
export async function suitePlan(
  env: HeavyEnv,
  suite: string,
  input: Omit<PlanInput, 'env' | 'perWorkerBytes'> = {},
): Promise<WorkerPlan> {
  const readings = budgetReadings(env, input.cpu?.cpus);
  const memory = input.memory ?? readings.memory;
  const budget =
    input.memory === undefined ? readings.budget : memoryBudget(env, input.cpu?.cpus, memory);
  return allocatedWorkerPlan(
    { ...readings, memory, budget },
    await suiteWorkerBytes(env, suite),
    input,
  );
}
