// What one test worker costs, MEASURED: each run samples its `bun test` workers' resident peaks and
// keeps the newest per suite beside the machine ledger, and the planner divides by their p95. Until
// a suite has enough of them, `WORKER_BYTES` (the documented table) is the figure.

// why: Bun ships no atomic-rename primitive.
import { renameSync } from 'node:fs';
import { heavyState } from './heavy';
import type { HeavyEnv } from './heavy-env';
import type { ProcessTable, Repeat } from './process-tree';
import { childPeaks, readProcessTable, unrefRepeat } from './process-tree';
import type { PlanInput, WorkerPlan } from './test-workers';
import { ISOLATED_WORKER_BYTES, WORKER_BYTES, workerPlan } from './test-workers';

export const WORKER_PEAKS_FILE = 'worker-peaks.json';
/** The newest this many peaks per suite: a handful of runs, so a heavier corpus shows within days. */
export const KEPT_PEAKS = 64;
/** Fewer than this plans on the default: one batch of four workers, never one lucky process. */
export const MIN_PEAKS = 4;
/** How often a running batch's workers are read. A worker's peak lasts seconds, not milliseconds. */
export const SAMPLE_MS = 500;

export type WorkerPeaks = Readonly<Record<string, readonly number[]>>;

const ISOLATED_SUFFIX = ':isolate';

/** Nearest-rank: the smallest value at or above 95% of the sorted samples. */
export const p95 = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
};

/** One store key per suite and mode: an isolated worker re-evaluates its module graph per file. */
export const suiteKey = (type: string | undefined, isolate: boolean): string =>
  `${type ?? 'all'}${isolate ? ISOLATED_SUFFIX : ''}`;

/** The planning figure for `suite`: the measured p95, or the mode's default until there are enough. */
export const perWorkerBytes = (suite: string, store: WorkerPeaks): number => {
  const peaks = Object.hasOwn(store, suite) ? (store[suite] ?? []) : [];
  if (peaks.length >= MIN_PEAKS) return p95(peaks);
  return suite.endsWith(ISOLATED_SUFFIX) ? ISOLATED_WORKER_BYTES : WORKER_BYTES;
};

/** A store that is missing, corrupt or half-written is an empty one: the default then plans. */
export async function readWorkerPeaks(dir: string): Promise<WorkerPeaks> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await Bun.file(`${dir}/${WORKER_PEAKS_FILE}`).text());
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  // `fromEntries` defines own keys: a suite named `__proto__` in the file is data, not a prototype.
  return Object.fromEntries(
    Object.entries(parsed)
      .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
      .map(([suite, values]) => [
        suite,
        values.filter(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value) && value > 0,
        ),
      ]),
  );
}

/** Appends `peaks` to `suite`'s, keeping the newest `KEPT_PEAKS`; written whole, then renamed. */
export async function recordWorkerPeaks(
  dir: string,
  suite: string,
  peaks: readonly number[],
): Promise<void> {
  if (peaks.length === 0) return;
  const store = await readWorkerPeaks(dir);
  const kept = Object.hasOwn(store, suite) ? (store[suite] ?? []) : [];
  const next = { ...store, [suite]: [...kept, ...peaks].slice(-KEPT_PEAKS) };
  const path = `${dir}/${WORKER_PEAKS_FILE}`;
  const temp = `${path}.${String(process.pid)}.tmp`;
  await Bun.write(temp, JSON.stringify(next));
  renameSync(temp, path);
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
  const sample = (): void => childPeaks(pid, read(), peaks);
  sample();
  const stop = repeat(sample, SAMPLE_MS);
  return () => {
    stop();
    sample();
    return [...peaks.values()].filter((peak) => peak > 0);
  };
}

/** The peaks this machine measured, where the ledger keeps its state; none where it is off (CI). */
async function machinePeaks(env: HeavyEnv): Promise<WorkerPeaks> {
  try {
    const state = await heavyState({ ...env, ULTIMATE_HEAVY_HOLD: undefined });
    return state.on ? await readWorkerPeaks(state.dir) : {};
  } catch {
    // An unusable ledger is said by the ledger itself when the run enters it; the plan defaults.
    return {};
  }
}

/** The plan for `suite`, at its measured per-worker figure: one planner, every parallel step. */
export async function suitePlan(
  env: HeavyEnv,
  suite: string,
  input: Omit<PlanInput, 'env' | 'perWorkerBytes'> = {},
): Promise<WorkerPlan> {
  return workerPlan({
    ...input,
    env,
    perWorkerBytes: perWorkerBytes(suite, await machinePeaks(env)),
  });
}
