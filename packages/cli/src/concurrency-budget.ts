// ONE memory budget for every parallel pool in a gate: test workers, island bundling, the typecheck
// compiler and the tracked-app gate. The cap is what this process may use (cgroup `memory.max`, else
// host RAM); a local run keeps the parent's reserve before any pool spends it.

// why: CPU counts alone plan every pool for the host's cores inside a 16 GiB cgroup. The test
// planner already reads the cap (`test-workers.ts`); the other pools delegate here so they cannot
// drift from it.

// why: Bun exposes no host RAM reading.
import { totalmem } from 'node:os';
import { asyncContext } from '@ultimat3/core';
import type { CpuLimit } from './cpu-limit';
import { detectCpuLimit } from './cpu-limit';
import { CHECK_COMPILER_PEAK_MB } from './heavy-weights';
import type { MemoryLimit } from './memory-limit';
import { cgroupLimit, cgroupLimitBytes, parseBytes } from './memory-limit';
import {
  CGROUP_BUDGET_CAP_BYTES,
  MEMORY_BUDGET_ENV,
  PARENT_RESERVE_BYTES,
  shareBytes,
  WORKER_BYTES,
  workerPlan,
} from './test-workers';

export type BudgetEnv = Readonly<Record<string, string | undefined>>;

// In-process host checks have no child environment. Concurrent steps must not mutate Bun.env.
const admittedBytes = asyncContext<number>('the admitted lane memory budget');
export const withinLane = <T>(bytes: number, run: () => T): T =>
  admittedBytes.run(Math.min(admittedBytes.get() ?? bytes, bytes), run);

/** The readings this run is sizing from, injected by callers that already measured them. */
export function budgetReadings(env: BudgetEnv = Bun.env, cpus?: number): PoolInput {
  const cpu =
    cpus === undefined
      ? detectCpuLimit()
      : { cpus: Math.max(1, Math.trunc(cpus)), source: 'machine' as const };
  const cap = cgroupLimit();
  const host = totalmem();
  const memory: MemoryLimit =
    cap !== undefined && Number.isFinite(cap.bytes) && cap.bytes < host
      ? { ...cap, source: 'cgroup' }
      : { bytes: host, source: 'machine' };
  return { env, cpu, memory, budget: memoryBudget(env, cpu.cpus, memory, host) };
}

// Host checks budget four CPU threads per compiler.
export const COMPILER_THREADS = 4;

/** What each pool spends for one unit of width. Whole-tree RSS, so the units are comparable. */
export const POOL_UNIT_BYTES = {
  // One island `Bun.build` with its plugin graphs, measured on the reference app's group builds.
  bundler: 768 * 1024 * 1024,
  // One host-check `tsc`, at its measured peak (`heavy-weights.ts`).
  compiler: CHECK_COMPILER_PEAK_MB * 1024 * 1024,
  // One tracked app built and verified by the app gate (a build tree and its browser process).
  appGate: 8 * 1024 * 1024 * 1024,
} as const;

export interface MemoryBudget {
  /** The effective cap: the cgroup cap when finite and below host RAM, else `totalmem()`. */
  readonly totalBytes: number;
  /** The parent's share, never given to a pool. */
  readonly reserveBytes: number;
  /** What the pools may divide. Zero at a cap at or below the reserve. */
  readonly availableBytes: number;
  /** Whether the cap came from a cgroup rather than the host. */
  readonly cgroupLimited: boolean;
}

/** `max(1, min(cpu, floor(bytes / unit)))` for each pool, with no NaN or fractional widths. */
const width = (cpu: number, bytes: number, unit: number): number =>
  Math.max(1, Math.min(Math.max(1, Math.trunc(cpu)), Math.floor(bytes / unit)));

/**
 * The shared limit. Inject `limit`, `hostBytes` and `env` to size a run without reading this
 * process's cgroup; callers get the detected readings. `ULTIMATE_TEST_MEMORY_BUDGET` may narrow the
 * cap, so a test-worker override also narrows the bundler, compiler and app gate.
 */
export function memoryBudget(
  env: BudgetEnv = Bun.env,
  _cpus?: number,
  limit: MemoryLimit | undefined = undefined,
  hostBytes: number = totalmem(),
): MemoryBudget {
  // An injected reading wins: tests pass one and never read this process's real cgroup.
  const cap = limit === undefined ? cgroupLimitBytes() : undefined;
  const capped = cap !== undefined && Number.isFinite(cap) && cap < hostBytes;
  const detected: MemoryLimit = limit ?? {
    bytes: capped ? cap : hostBytes,
    source: capped ? 'cgroup' : 'machine',
  };
  const raw = env[MEMORY_BUDGET_ENV]?.trim();
  const override = raw === undefined || raw === '' ? undefined : parseBytes(raw);
  const totalBytes = Math.min(hostBytes, detected.bytes);
  const cgroupLimited = detected.source === 'cgroup' && totalBytes < hostBytes;
  const effective = { bytes: totalBytes, source: cgroupLimited ? 'cgroup' : 'machine' } as const;
  const share = Math.min(totalBytes, CGROUP_BUDGET_CAP_BYTES, shareBytes(effective, env));
  const lane = Math.min(
    admittedBytes.get() ?? share,
    parseBytes(env['ULTIMATE_LANE_BYTES'] ?? '') ?? share,
  );
  return {
    totalBytes,
    reserveBytes: PARENT_RESERVE_BYTES,
    availableBytes: Math.max(
      0,
      Math.floor(Math.min(share - PARENT_RESERVE_BYTES, override ?? share, lane)),
    ),
    cgroupLimited,
  };
}

export interface PoolWidths {
  readonly testWorkers: number;
  readonly bundler: number;
  readonly compiler: number;
  readonly appGates: number;
}

/**
 * Widths from one cap. `testWorkers` delegates to `workerPlan`, the one test-sizing path: its
 * measured worker cost and CPU ceilings remain authoritative within the admitted lane.
 */
export interface PoolInput {
  readonly env: BudgetEnv;
  readonly cpu: CpuLimit;
  readonly memory: MemoryLimit;
  readonly budget: MemoryBudget;
}

/** Sizing with all readings injected: tests never read this process's cgroup or CPU quota. */
export function widths(input: PoolInput): PoolWidths {
  const cpu = Math.max(1, Math.trunc(input.cpu.cpus));
  const bytes = input.budget.availableBytes;
  // Each width is for one admitted lane. A child must not rediscover the parent's whole cap.
  // Worker and tracked-app unit costs include their process trees, with one nested build at a time.
  const nested =
    admittedBytes.get() !== undefined ||
    [
      'ULTIMATE_VERIFY_STEP',
      'BUN_TEST_WORKER_ID',
      'ULTIMATE_TEST_WORKER',
      'ULTIMATE_APP_GATE_CHILD',
    ].some((key) => Boolean(input.env[key]));
  return {
    get testWorkers() {
      return allocatedWorkerPlan(input, WORKER_BYTES).workers;
    },
    bundler: nested ? 1 : width(cpu, bytes, POOL_UNIT_BYTES.bundler),
    compiler: width(cpu / COMPILER_THREADS, bytes, POOL_UNIT_BYTES.compiler),
    appGates: width(cpu, bytes, POOL_UNIT_BYTES.appGate),
  };
}

/** Keep the test planner's validation and CPU rules; only its spendable bytes are narrowed. */
export function allocatedWorkerPlan(
  input: PoolInput,
  perWorkerBytes: number,
  options: Parameters<typeof workerPlan>[0] = {},
) {
  const raw = input.env[MEMORY_BUDGET_ENV]?.trim();
  // Only the suite planner parses invalid test flags and emits their established diagnostics.
  const budget =
    raw && parseBytes(raw) === undefined ? raw : String(Math.max(1, input.budget.availableBytes));
  return workerPlan({
    cpu: input.cpu,
    memory: input.memory,
    ...options,
    env: { ...input.env, [MEMORY_BUDGET_ENV]: budget },
    perWorkerBytes,
  });
}

/** Reserve each minimum first, then divide unused bytes. No allocation means take turns. */
export function laneAllowances(bytes: number, costs: readonly number[]): readonly number[] {
  const remaining = bytes - costs.reduce((sum, cost) => sum + cost, 0);
  if (remaining < 0 || costs.length < 2) return [];
  const extra = Math.floor(remaining / costs.length);
  return costs.map((cost) => cost + extra);
}

/** The widths for this process: detect the limits once, then size every pool from the same cap. */
export function poolWidths(
  env: BudgetEnv = Bun.env,
  cpus: number | undefined = undefined,
  budget: MemoryBudget | undefined = undefined,
): PoolWidths {
  const input = budgetReadings(env, cpus);
  return budget === undefined ? widths(input) : widths({ ...input, budget });
}
