// How wide a parallel test run goes, decided in one place. `x test --workers`, `x verify
// --workers` and every parallel step of the gate read this — a second default would split the same
// suite two different ways, and the `--workers N` a failure's reproduction prints would then name
// a width the gate never ran.

import { assert, UltimateError } from '@ultimat3/core';
import type { TestType } from '@ultimat3/testing';
import { runnableHere } from './cli-runner';
import type { CpuLimit } from './cpu-limit';
import { detectCpuLimit } from './cpu-limit';
import { coreCap } from './heavy-cores';
import { ciRunner } from './heavy-env';
import {
  CGROUP_MARGIN_BYTES,
  defaultShareBytes,
  LEDGER_SHARE,
  ledgerCapacityMb,
} from './heavy-memory';
import type { MemoryLimit } from './memory-limit';
import { detectMemoryLimit, parseBytes } from './memory-limit';
import { msg } from './messages';

/**
 * `ULTIMATE_TEST_MEMORY_BUDGET` or `ULTIMATE_TEST_MAX_WORKERS` set to something that does not
 * parse. Refused rather than ignored: a typo read as "the default" is a run sized for a machine
 * the caller said this is not.
 */
export class TestBudgetInvalidError extends UltimateError {
  constructor(name: string, value: string) {
    super({
      code: 'X_TEST_BUDGET_INVALID',
      cause: `${name}=${JSON.stringify(value)} does not parse — ${
        name === 'ULTIMATE_TEST_MAX_WORKERS'
          ? 'expected a positive integer'
          : 'expected a size such as 3g, 512m or 4GiB'
      }`,
      fix:
        name === 'ULTIMATE_TEST_MAX_WORKERS'
          ? 'ULTIMATE_TEST_MAX_WORKERS=4 x verify'
          : 'ULTIMATE_TEST_MEMORY_BUDGET=3g x verify',
    });
  }
}

/** The cores a plan may use: the cgroup CPU quota when one binds, else the machine's (`cpu-limit.ts`). */
export const availableCpus = (): number => detectCpuLimit().cpus;

/**
 * The width of a default run is `min(cpu-derived, memory-derived)`, both read from what THIS
 * process may use — the cgroup's CPU quota and `memory.max` when set, the machine's figures only
 * when unlimited (`cpu-limit.ts`, `memory-limit.ts`):
 *
 * - **cpu**: on a shared box, the cores less one for the parent (the `x` process and Bun's
 *   coordinator), held to the local core ceiling (`heavy-cores.ts`). A CI runner has no ceiling and
 *   is the run's alone, so every core works: 3 workers on a 4-core runner was 276 s of a 5-minute
 *   part. Oversubscribed cores only multiply memory.
 * - **memory**: the half of the limit heavy work may take — the machine ledger's own capacity
 *   (`heavy-memory.ts`), so the plan is what an empty ledger admits — less `PARENT_RESERVE_BYTES`,
 *   divided by what one worker MEASURABLY costs: the p95 of earlier runs' worker peaks
 *   (`worker-peaks.ts`), `WORKER_BYTES` until a suite has enough of them.
 *
 * The limit, never "free" memory: `MemAvailable` counts reclaimable page cache, and on 2026-09-27
 * two gates each planning on it OOM-killed a 45 GB box with no swap. Free memory only NARROWS a
 * batch (`liveWidth`). Until 2026-11-29 the memory side was 25% of `os.totalmem()` at a fixed
 * 1.25 GiB a worker. Inside
 * a capped cgroup that planned for the host: a developerz.ai run capped at 45 GB of a 64 GB box
 * planned 8 workers off 13.7 GB, and the platform measured 24 GB peaks per gate (ultimate#1422).
 * `ULTIMATE_TEST_MEMORY_BUDGET` (e.g. `3g`) replaces the memory budget, `ULTIMATE_TEST_MAX_WORKERS`
 * caps the width, and an explicit `--workers` wins over both.
 */

/**
 * What a test run costs beside its workers: the `x` parent, Bun's coordinator and the first
 * database boot. One worker in `examples/dummy` peaked at 1,915 MB (`x test unit --workers 1`) and
 * 1,964 MB with coverage (`ULTIMATE_HEAVY_CORES=1 x verify --only unit`): this plus one worker.
 */
export const PARENT_RESERVE_BYTES = 704 * 1024 * 1024;

/** The cores the parent keeps on a shared box: one, never counted as a worker's. */
export const PARENT_CPUS = 1;

/**
 * What one test worker is planned at until a suite has measured peaks of its own. MEASURED,
 * whole-tree RSS sampled every 200 ms, Bun 1.4.0, 12-core box, `As of 2026-09-27`, NO isolation:
 *
 *   | corpus                                  | workers | batch | peak tree | tree / worker |
 *   |-----------------------------------------|---------|-------|-----------|---------------|
 *   | framework unit (1620 files)             | 4       | 24    | 3.61-3.78 GB | 0.90-0.95 GB |
 *   | one adopter's unit (768 files)          | 4       | 24    | 4.26-4.58 GB | 1.07-1.15 GB |
 *   | one adopter's unit (768 files)          | 4       | 48    | 4.35 GB   | 1.09 GB       |
 *   | one adopter's unit (768 files)          | 3       | 24    | 3.28-3.61 GB | 1.09-1.20 GB |
 *
 * The planning figure is what the TREE costs per worker at its peak — the `x` parent and Bun's
 * coordinator included — rounded up from the heaviest corpus, not the largest single worker:
 * workers do not all peak at the same instant. The floor of a worker is not the runner: a Bun
 * process that has booted ONE PGlite sits at 0.9-1.1 GB RSS even after `close()` and a full GC
 * (measured standalone), so a suite on the embedded database cannot plan below ~1 GB a worker.
 */
export const WORKER_BYTES = 1.25 * 1024 * 1024 * 1024;

/**
 * The same figure for an ISOLATED run, until measured: every file re-evaluates its module graph,
 * and a worker's tree counts what its tests spawn. MEASURED per worker tree (`worker-peaks.ts`),
 * this repository, 12 cores, Bun 1.4.4, `As of 2026-11-29`: unit 0.36-1.57 GB over 12 batches,
 * contract 1.49-1.71 GB (a scaffold `tsc` under each worker). Rounded up from the heaviest.
 */
export const ISOLATED_WORKER_BYTES = 1.75 * 1024 * 1024 * 1024;

/** The fewest workers `--workers` accepts and the fewest a default plans: one is a legal width. */
export const WORKER_FLOOR = 1;

/**
 * Files each ISOLATED worker is handed before its `bun test` process is thrown away and a fresh one
 * takes the next batch (`test-batches.ts`). It was 24 while a finished file's global stayed alive
 * (through Bun 1.4.5), so the heap grew with every file. Bun 1.5.0, the floor, frees it, and a
 * recycle is pure cost: every batch waits on its slowest file and starts its workers again.
 * MEASURED, this repository, 8 cores, Bun 1.5.0, `As of 2026-12-24`:
 *
 *   | corpus                           | workers | files / worker | wall       | one worker's peak | tree     |
 *   |----------------------------------|---------|----------------|------------|-------------------|----------|
 *   | 174 files that boot a PGlite     | 2       | 24             | 415 s      | 1,432 MB          | 2,325 MB |
 *   | 174 files that boot a PGlite     | 2       | 87             | 356 s      | 1,458 MB          | 2,209 MB |
 *   | 288 light unit files, two rounds | 3       | 24             | 98, 150 s  | 514, 1,051 MB     | 1.0, 1.5 GB |
 *   | 288 light unit files, two rounds | 3       | 96             | 78, 97 s   | 465, 574 MB       | 1.3, 1.4 GB |
 *
 * A recycle point stays, at the most this measured: past it the peak is a guess.
 */
export const BATCH_FILES_PER_WORKER = 96;

/**
 * The recycle point WITHOUT isolation (the default since 22.7). A shared worker's peak is set by
 * its live PGlite, not by how many files it has run, and a batch boundary is pure cost: every
 * worker restarts, re-imports the app and re-boots its database, and the batch waits on its
 * slowest file. Measured on one adopter's unit tier (768 files, 281 s of file time, 3 workers,
 * no isolation): 6 batches of 48/worker 150-172 s, ONE batch 92-94 s at 3.9 GB peak — the work
 * floor (281 s / 3). 256 a worker keeps a recycle point for a corpus far past that size.
 */
export const SHARED_BATCH_FILES_PER_WORKER = 256;

/**
 * The most `--workers` accepts, on either command. Not a default and not a memory rule — a sanity
 * bound: without one `--workers 5000` parsed, the run clamped only to the file count, and it
 * started one Bun process per test FILE. An explicit width below it is the caller's call.
 */
export const WORKER_CEILING = 64;

/** Replaces the budget: `3g`, `512m`, `4GiB`, or a byte count. */
export const MEMORY_BUDGET_ENV = 'ULTIMATE_TEST_MEMORY_BUDGET';

/** Caps the default width: a positive integer. */
export const MAX_WORKERS_ENV = 'ULTIMATE_TEST_MAX_WORKERS';

type Env = Readonly<Record<string, string | undefined>>;

/** Why the width is what it is, in words a step line can print. */
export interface WorkerPlan {
  readonly workers: number;
  /** The memory the workers may take: the env override, or `BUDGET_RULE` of the limit. */
  readonly budgetBytes: number;
  /** What one worker is planned at: measured p95, or `WORKER_BYTES`. */
  readonly perWorkerBytes: number;
  readonly cpuWorkers: number;
  readonly memoryWorkers: number;
  /** Which bound decided the width. */
  readonly boundBy: 'cpus' | 'memory' | 'max-workers';
  /** `ci`: a CI runner's whole hardware. `shared`: a budget (`shareBytes`). */
  readonly mode: 'ci' | 'shared';
  /** What heavy work may take before the parent's share — the budget the mode line names. */
  readonly shareBytes: number;
  readonly memory: MemoryLimit;
  readonly cpu: CpuLimit;
  /** `4 workers = min(cpu 4, mem 4.3 GB / 0.9 GB per worker)` — the step line's suffix. */
  readonly reason: string;
}

/** What a plan is computed from; each defaults to this process's own reading. */
export interface PlanInput {
  readonly cpu?: CpuLimit;
  readonly memory?: MemoryLimit;
  readonly perWorkerBytes?: number;
  /** The local core ceiling (`heavy-cores.ts`) with no load counted; `undefined` is none, as in CI. */
  readonly coreCap?: number | undefined;
  /**
   * The box's cores and its runnable tasks now, for the ceiling when `coreCap` is not given; this
   * machine's when absent. The plan reads the cores only: a burst of runnable tasks is the lease's
   * to narrow for one batch, never the whole run's plan.
   */
  readonly load?: { readonly cores: number; readonly runnable: number };
  readonly env?: Env;
}

// Sizes spelled as products, never `**`: an exponent beside `Math.min` reads as a backoff curve to
// the flight-copies guard (`X_FLIGHT_SECOND_CURVE`), and this file has none.
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const gb = (bytes: number): string => (bytes / GIB).toFixed(1);

/**
 * The per-worker figure a plan divides by: the one handed in, else `WORKER_BYTES`. A NaN or a
 * non-positive figure is a measurement bug upstream, refused here: divided by, it plans 0 or ∞.
 */
export function workerFigure(bytes: number | undefined): number {
  if (bytes === undefined) return WORKER_BYTES;
  assert(
    Number.isFinite(bytes) && bytes > 0,
    `a per-worker figure of ${String(bytes)} bytes is not a positive finite size`,
    'x heavy status   # then delete worker-peaks/ in the ledger directory it names',
  );
  return bytes;
}

/**
 * What one run's workers may take on a host with no cgroup cap, at most: an 8-16 GB laptop's
 * worth, whatever the box (owner, 2026-11-29: "no repos should eat more than 8-16gb").
 */
export const SHARED_BUDGET_BYTES = 10 * GIB;

/**
 * Under a cgroup cap, the most a run plans on however large the cap: the compile-heavy ceiling
 * (owner, 2026-11-29: 16 GB only for compile-heavy work).
 */
export const CGROUP_BUDGET_CAP_BYTES = 16 * GIB;

/** `memoryBudget`'s default, as every help line and page prints it — derived, never restated. */
export const BUDGET_RULE = `on a CI runner the whole memory limit; under a cgroup cap the cap less ${String(CGROUP_MARGIN_BYTES / GIB)} GiB, up to ${String(CGROUP_BUDGET_CAP_BYTES / GIB)} GiB; elsewhere ${String(LEDGER_SHARE * 100)}% of RAM up to ${String(SHARED_BUDGET_BYTES / GIB)} GiB; less ${String(PARENT_RESERVE_BYTES / MIB)} MiB`;

/** `ci` on a CI runner's own variable (`heavy-env.ts`), else `shared`. */
export const planMode = (env: Env): WorkerPlan['mode'] => (ciRunner(env) ? 'ci' : 'shared');

/**
 * The memory heavy work may take before the parent's share: a CI runner's whole limit; else the
 * ledger's capacity (its override included; with the ledger off, its default share), held to
 * `CGROUP_BUDGET_CAP_BYTES` under a cgroup cap and `SHARED_BUDGET_BYTES` without one.
 */
export function shareBytes(limit: MemoryLimit, env: Env = Bun.env): number {
  if (planMode(env) === 'ci') return Math.max(0, limit.bytes);
  const ledgerMb = ledgerCapacityMb(env, limit);
  const share = ledgerMb > 0 ? ledgerMb * MIB : defaultShareBytes(limit);
  return Math.min(share, limit.source === 'cgroup' ? CGROUP_BUDGET_CAP_BYTES : SHARED_BUDGET_BYTES);
}

/** The memory a default run's workers plan on: the env override, or `BUDGET_RULE` of `limit`. */
export function memoryBudget(limit: MemoryLimit = detectMemoryLimit(), env: Env = Bun.env): number {
  const raw = env[MEMORY_BUDGET_ENV];
  if (raw !== undefined && raw.trim() !== '') {
    const bytes = parseBytes(raw);
    if (bytes === undefined) throw new TestBudgetInvalidError(MEMORY_BUDGET_ENV, raw);
    return bytes;
  }
  return Math.max(0, Math.floor(shareBytes(limit, env) - PARENT_RESERVE_BYTES));
}

const maxWorkersOf = (env: Env): number | undefined => {
  const raw = env[MAX_WORKERS_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) throw new TestBudgetInvalidError(MAX_WORKERS_ENV, raw);
  return value;
};

/**
 * `min(cpu, floor(budget / per worker))`, at least one, at most `WORKER_CEILING`, then
 * `ULTIMATE_TEST_MAX_WORKERS`. One where the whole limit holds less than one is planned at too, and the
 * reason says so before the run: the figure is the heaviest corpus measured, and `examples/dummy` passes
 * in 1920 MiB at a peak of 1,572. Refused, a suite that fits would be red; killed, it says why
 * (`namingMemory`). The file-count clamp is `test-passes.ts`'s, because only the caller
 * knows the selection.
 */
export function workerPlan(input: PlanInput = {}): WorkerPlan {
  const env = input.env ?? Bun.env;
  const cpu = input.cpu ?? detectCpuLimit();
  const memory = input.memory ?? detectMemoryLimit();
  const perWorkerBytes = workerFigure(input.perWorkerBytes);
  // The plan's ceiling is the box's, not this instant's load: a burst of runnable tasks at startup
  // would otherwise cap the whole run. Each batch's lease applies the live cap (`heavy.ts`).
  const ceiling = 'coreCap' in input ? input.coreCap : coreCap(env, input.load?.cores, 0);
  const budgetBytes = memoryBudget(memory, env);
  // A CI runner (no local ceiling) is the run's alone and its parent idles while workers run.
  const parent = ceiling === undefined ? 0 : PARENT_CPUS;
  const cpuWorkers = Math.min(
    Math.max(WORKER_FLOOR, Math.trunc(cpu.cpus) - parent),
    ceiling ?? Number.POSITIVE_INFINITY,
  );
  const memoryWorkers = Math.max(WORKER_FLOOR, Math.floor(budgetBytes / perWorkerBytes));
  const cap = maxWorkersOf(env);
  let workers = Math.min(cpuWorkers, memoryWorkers, WORKER_CEILING);
  let boundBy: WorkerPlan['boundBy'] = memoryWorkers <= cpuWorkers ? 'memory' : 'cpus';
  if (cap !== undefined && cap < workers) {
    workers = cap;
    boundBy = 'max-workers';
  }
  const noun = workers === 1 ? 'worker' : 'workers';
  const reason =
    msg('cli.plan.workers', {
      workers,
      noun,
      cpu: cpuWorkers,
      budget: gb(budgetBytes),
      perWorker: gb(perWorkerBytes),
    }) +
    (boundBy === 'max-workers' ? `, ${MAX_WORKERS_ENV}=${String(cap)}` : '') +
    (PARENT_RESERVE_BYTES + perWorkerBytes > memory.bytes
      ? msg('cli.plan.short', { limit: gb(memory.bytes) })
      : '');
  return {
    workers,
    budgetBytes,
    perWorkerBytes,
    cpuWorkers,
    memoryWorkers,
    boundBy,
    mode: planMode(env),
    shareBytes: shareBytes(memory, env),
    memory,
    cpu,
    reason,
  };
}

/** `memory limit 10.0 GB (cgroup), 12 cores (machine), mode=shared (budget 10 GB)`: what was read. */
export const limitsLine = (
  plan: Pick<WorkerPlan, 'memory' | 'cpu' | 'mode' | 'shareBytes'>,
): string =>
  msg('cli.plan.limits', {
    memory: gb(plan.memory.bytes),
    memorySource: plan.memory.source,
    cpus: plan.cpu.cpus,
    cpuSource: plan.cpu.source,
    mode:
      plan.mode === 'ci'
        ? msg('cli.plan.modeCi')
        : msg(plan.memory.source === 'cgroup' ? 'cli.plan.modeCgroup' : 'cli.plan.modeShared', {
            budget: gb(plan.shareBytes),
          }),
  });

/**
 * Re-plan against what the machine can grant NOW: before each batch a parallel run narrows to the
 * workers `available` memory holds at the measured per-worker figure, never below one.
 */
export const liveWidth = (want: number, availableBytes: number, perWorkerBytes: number): number =>
  Math.max(
    WORKER_FLOOR,
    Math.min(
      want,
      Math.floor((availableBytes - PARENT_RESERVE_BYTES) / Math.max(1, perWorkerBytes)),
    ),
  );

/**
 * A plan cut short by the selection: one worker per file. It read `4 of 6 workers`, and a run the
 * machine then narrowed read `2 of 4 of 6 workers`.
 */
export const fileBoundWidth = (files: number, reason: string): string =>
  `${String(files)} ${files === 1 ? 'worker' : 'workers'}, one per file (plan: ${reason})`;

/** What a step line says of its width before the run: who decided it, and from what. */
export const plannedReason = (
  plan: Pick<WorkerPlan, 'workers' | 'reason'> | undefined,
  workers: number,
  files: number,
): string => {
  if (plan === undefined) return `${String(Math.min(workers, files))} workers (--workers)`;
  return files < plan.workers ? fileBoundWidth(files, plan.reason) : plan.reason;
};

/**
 * The step line's width: the plan when the run reached it, else the widest batch beside the plan.
 * Never "held by another run": the core cap narrows a run on a machine with nobody else on it.
 */
export const reachedWidth = (peak: number, planned: number, reason: string): string =>
  peak < planned
    ? msg('cli.test.narrowedWhy', { peak, planned, reason, status: runnableHere('x heavy status') })
    : reason;

/**
 * The width alone, for `cpus` cores and `total` bytes with no local core ceiling — the public
 * shape `@ultimat3/cli` has exported since before the planner read the cgroup, kept as it was.
 * Its defaults are what this process may use (`cpu-limit.ts`, `memory-limit.ts`).
 */
/** Where an omitted reading of `defaultWorkers` comes from: this process's own limits. */
export interface DetectLimits {
  readonly cpu: () => CpuLimit;
  readonly memory: () => MemoryLimit;
}

const DETECTED: DetectLimits = { cpu: detectCpuLimit, memory: detectMemoryLimit };

export const defaultWorkers = (
  cpus?: number,
  total?: number,
  env: Env = Bun.env,
  detect: DetectLimits = DETECTED,
): number =>
  workerPlan({
    // An omitted reading is this process's own, its source kept: a 10 GiB cgroup cap stays a cap
    // (budgeted as one), never relabelled as a 10 GiB host's RAM and halved.
    cpu: cpus === undefined ? detect.cpu() : { cpus, source: 'machine' },
    memory: total === undefined ? detect.memory() : { bytes: total, source: 'machine' },
    coreCap: undefined,
    env,
  }).workers;

/**
 * The width for a parallel suite that SHARES the machine — `x verify` runs the static steps beside
 * `live`, `job`, `e2e` and `eval` (`verify-run.ts`). The default is already one worker per core at
 * most, so this is the same plan; it stays a name of its own so the overlap window has one reader.
 */
export const sharedWorkers = (cpus?: number, total?: number, env: Env = Bun.env): number =>
  defaultWorkers(cpus, total, env);

/**
 * Which types run across worker processes, and why the other two cannot.
 *
 * Parallel is safe when the only thing a test file shares with another file is the database, and
 * the database is per worker by construction (`BUN_TEST_WORKER_ID` → one clone of the migrated
 * template, `@ultimat3/testing`'s `acquireWorkerDatabase`). Every other process-global in this
 * framework — the permission set, the roles, the entity/action/query registries, the error-code
 * titles, the fixture bag — is handled by `--isolate` giving each FILE its own module registry.
 *
 * | Type | Why |
 * |---|---|
 * | `live` | **serial.** A logical replication slot and a publication are named at the Postgres
 * CLUSTER level, not inside a database, and this repo's own feed tests hard-code
 * `x_live_slot` / `x_live_pub` against `TEST_REPLICATION_URL` — the one server, never a per-worker
 * clone. Two workers would race `pg_create_logical_replication_slot` and the loser's failure would
 * read as a flake. A per-worker database does not isolate a cluster-wide object |
 * | `e2e` | **serial.** It runs against the *built output*: one `dist/`, one service-worker
 * registration, one browser profile. There is nothing per-worker to hand it, and the type is
 * seconds at most, so a split would buy a race and no time |
 *
 * The two are named here rather than tested for, because "can this type be sharded?" is a design
 * fact about the type, not something a run can discover about itself.
 */
export const SERIAL_TYPES: readonly TestType[] = ['live', 'e2e'];
