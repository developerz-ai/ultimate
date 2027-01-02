// The default width of a parallel test run: a memory BUDGET divided by what a worker costs, never
// more workers than cores. Refusals first — a budget that does not parse must never mean "default".

import { describe, expect, test } from 'bun:test';
import { runnableHere } from './cli-runner';
import { BUSY_CORE_FLOOR, coreCap, LOCAL_CORE_CAP } from './heavy-cores';
import { CGROUP_MARGIN_BYTES } from './heavy-memory';
import { detectMemoryLimit, parseBytes } from './memory-limit';
import {
  availableCpus,
  BUDGET_RULE,
  CGROUP_BUDGET_CAP_BYTES,
  defaultWorkers,
  fileBoundWidth,
  limitsLine,
  liveWidth,
  MAX_WORKERS_ENV,
  MEMORY_BUDGET_ENV,
  memoryBudget,
  PARENT_CPUS,
  PARENT_RESERVE_BYTES,
  plannedReason,
  reachedWidth,
  SHARED_BUDGET_BYTES,
  sharedWorkers,
  TestBudgetInvalidError,
  WORKER_BYTES,
  WORKER_CEILING,
  WORKER_FLOOR,
  workerPlan,
} from './test-workers';

const GiB = 1024 ** 3;
const NO_ENV = {};

describe('unit · the budget refuses what it cannot read', () => {
  test('a memory budget that does not parse is X_TEST_BUDGET_INVALID, naming the value', () => {
    for (const raw of ['lots', '3x', '-1g', '0', 'g']) {
      expect(() => memoryBudget(machine(16), { [MEMORY_BUDGET_ENV]: raw })).toThrow(
        expect.objectContaining({ code: 'X_TEST_BUDGET_INVALID' }),
      );
    }
  });

  // Declared beside its one thrower — never in a file split off `errors.ts` for its size.
  test('the refusal is the class this module declares', () => {
    expect(() => memoryBudget(machine(16), { [MEMORY_BUDGET_ENV]: 'lots' })).toThrow(
      TestBudgetInvalidError,
    );
  });

  test('a worker cap that is not a positive integer is refused, not ignored', () => {
    for (const raw of ['0', '2.5', 'four', '-3']) {
      expect(() => workerPlan({ env: { [MAX_WORKERS_ENV]: raw } })).toThrow(
        expect.objectContaining({ code: 'X_TEST_BUDGET_INVALID' }),
      );
    }
  });

  test('sizes read as binary units whatever the spelling', () => {
    expect(parseBytes('3g')).toBe(3 * GiB);
    expect(parseBytes('3GiB')).toBe(3 * GiB);
    expect(parseBytes('512m')).toBe(512 * 1024 ** 2);
    expect(parseBytes('1.5G')).toBe(1.5 * GiB);
    expect(parseBytes('1073741824')).toBe(GiB);
    expect(parseBytes('3 tb')).toBeUndefined();
    expect(parseBytes(' \t2 k \n')).toBe(2 * 1024);
  });

  // The value is an env var or a flag: a long run of spaces before junk must not stall the read.
  test('a size is read in linear time, whatever spaces surround it', () => {
    const started = performance.now();
    expect(parseBytes(`0${' '.repeat(50_000)}!`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(50);
  }, 30_000);
});

const machine = (gib: number) => ({ bytes: gib * GiB, source: 'machine' as const });
const cgroup = (gib: number) => ({ bytes: gib * GiB, source: 'cgroup' as const });
const cores = (n: number) => ({ cpus: n, source: 'machine' as const });
const quota = (n: number) => ({ cpus: n, source: 'cgroup' as const });
/** A CI-shaped input: no local core ceiling, the documented per-worker figure. */
const plan = (input: Parameters<typeof workerPlan>[0]) =>
  workerPlan({ coreCap: undefined, env: NO_ENV, ...input });

describe('unit · the default width is min(cpu, memory)', () => {
  test('cpu-bound: a big memory limit on few cores plans cores less the parent', () => {
    const p = workerPlan({ cpu: cores(4), memory: machine(64), coreCap: 4, env: NO_ENV });
    expect(p.workers).toBe(3);
    expect(p.cpuWorkers).toBe(4 - PARENT_CPUS);
    expect(p.boundBy).toBe('cpus');
  });

  test('a CI runner (no local ceiling) is the run alone: every core works', () => {
    expect(plan({ cpu: cores(4), memory: machine(64) }).workers).toBe(4);
  });

  test('memory-bound: a small limit on many cores plans what the measured worker fits', () => {
    // A 10 GB host with no cgroup: half is 5 GiB, less the parent's 704 MiB = 4.3 GiB; 1 GiB a worker.
    const p = workerPlan({
      cpu: cores(12),
      memory: machine(10),
      perWorkerBytes: GiB,
      coreCap: 8,
      env: NO_ENV,
    });
    expect(p.budgetBytes).toBe(5 * GiB - PARENT_RESERVE_BYTES);
    expect(p.workers).toBe(4);
    expect(p.boundBy).toBe('memory');
    expect(p.reason).toBe('4 workers = min(cpu 8, mem 4.3 GB / 1.0 GB per worker)');
  });

  // #2280: 1920 MiB less the parent's 704 is 1216, and a worker is planned at 1280. Not refused: the unit
  // suite of `examples/dummy` passes in that, at a peak of 1,572 MiB.
  test('a limit that holds less than one planned worker still plans one, and says so', () => {
    const short = (memory: ReturnType<typeof machine>, perWorkerBytes?: number) =>
      plan({
        cpu: cores(4),
        memory,
        env: { GITHUB_ACTIONS: 'true' },
        ...(perWorkerBytes === undefined ? {} : { perWorkerBytes }),
      });
    const SAID = 'planned at more than the 1.9 GB here hold';
    const small = short(machine(1920 / 1024));
    expect([small.workers, small.boundBy]).toEqual([1, 'memory']);
    expect(small.reason).toStartWith('1 worker = min(cpu 4, mem 1.2 GB / 1.3 GB per worker), ');
    expect(small.reason).toContain(SAID);
    // Room for both, and a suite measured to need less: nothing to say.
    expect(short(machine(2)).reason).toEndWith('per worker)');
    expect(short(machine(1920 / 1024), GiB).reason).toEndWith('per worker)');
    // A budget below one worker under a limit that holds it: the rest is the gate's, not missing.
    const shared = plan({ cpu: cores(4), memory: { ...machine(4480 / 1024), source: 'cgroup' } });
    expect(shared.budgetBytes).toBe(1216 * 1024 ** 2);
    expect(shared.workers).toBe(1);
    expect(shared.reason).toEndWith('per worker)');
  });

  // Coordinator decision 2026-11-30 (owner: lean, "we dont want to be wasteful"): a cgroup cap is
  // the run's whole budget — the cap less the measured margin and the parent, never halved.
  test('a cgroup cap is the budget: the cap less the margin and the parent, not half of it', () => {
    const p = workerPlan({
      cpu: cores(12),
      memory: cgroup(10),
      perWorkerBytes: 1.15 * GiB,
      coreCap: 4,
      env: NO_ENV,
    });
    expect(p.budgetBytes).toBe(10 * GiB - CGROUP_MARGIN_BYTES - PARENT_RESERVE_BYTES);
    expect(p.workers).toBe(4);
    expect(limitsLine(p)).toEndWith('mode=shared (budget 7.5 GB of the cgroup cap)');
  });

  test('a large cgroup cap still plans at most the compile-heavy ceiling', () => {
    const p = workerPlan({ cpu: cores(64), memory: cgroup(45), coreCap: undefined, env: NO_ENV });
    expect(p.budgetBytes).toBe(CGROUP_BUDGET_CAP_BYTES - PARENT_RESERVE_BYTES);
  });

  test('the measured per-worker figure moves the plan: a lighter worker, more of them', () => {
    expect(plan({ cpu: cores(12), memory: machine(10), perWorkerBytes: 0.5 * GiB }).workers).toBe(
      8,
    );
    expect(plan({ cpu: cores(12), memory: cgroup(10) }).perWorkerBytes).toBe(WORKER_BYTES);
  });

  test('an unlimited cgroup plans from the machine figure', () => {
    // A 16 GB laptop: 8 GiB less 704 MiB at 1.25 GiB = 5 by memory; 4 cores less the parent = 3.
    const p = workerPlan({ cpu: cores(4), memory: machine(16), coreCap: 4, env: NO_ENV });
    expect(p.workers).toBe(3);
    expect(p.memory.source).toBe('machine');
    expect(limitsLine(p)).toBe(
      'memory limit 16.0 GB (machine), 4 cores (machine), mode=shared (budget 8.0 GB)',
    );
  });

  test('a CPU quota set binds the cpu side, and the line names the cgroup', () => {
    const p = workerPlan({ cpu: quota(2), memory: cgroup(16), coreCap: 4, env: NO_ENV });
    expect(p.workers).toBe(1);
    expect(p.cpuWorkers).toBe(1);
    expect(limitsLine(p)).toBe(
      'memory limit 16.0 GB (cgroup), 2 cores (cgroup), mode=shared (budget 13.5 GB of the cgroup cap)',
    );
  });

  test('off CI, the local core ceiling holds the cpu side', () => {
    expect(
      workerPlan({ cpu: cores(16), memory: machine(64), coreCap: 4, env: NO_ENV }).workers,
    ).toBe(4);
  });

  test('never fewer than one, on a starved or zero-core box', () => {
    expect(defaultWorkers(1, 64 * GiB, NO_ENV)).toBe(1);
    expect(defaultWorkers(0, 64 * GiB, NO_ENV)).toBe(1);
    expect(defaultWorkers(12, 0, NO_ENV)).toBe(WORKER_FLOOR);
  });

  test('the budget env replaces the memory side, and the cap env narrows it', () => {
    const env = { [MEMORY_BUDGET_ENV]: '10g' };
    expect(defaultWorkers(16, 64 * GiB, env)).toBe(8);
    const capped = plan({
      cpu: cores(16),
      memory: machine(64),
      env: { [MEMORY_BUDGET_ENV]: '10g', [MAX_WORKERS_ENV]: '3' },
    });
    expect(capped.workers).toBe(3);
    expect(capped.reason).toEndWith(`, ${MAX_WORKERS_ENV}=3`);
    // A cap above the plan is not a raise.
    expect(
      plan({ cpu: cores(4), memory: machine(16), env: { [MAX_WORKERS_ENV]: '12' } }).workers,
    ).toBe(4);
  });

  test("the machine ledger's own override sizes the memory side too", () => {
    expect(memoryBudget(machine(64), { ULTIMATE_HEAVY_MEMORY: '4g' })).toBe(
      4 * GiB - PARENT_RESERVE_BYTES,
    );
    // The ledger off: the share it would have taken.
    expect(memoryBudget(machine(16), { ULTIMATE_HEAVY_MEMORY: '0' })).toBe(
      8 * GiB - PARENT_RESERVE_BYTES,
    );
  });

  test('the rule every help line prints is the rule this module computes', () => {
    expect(BUDGET_RULE).toBe(
      'on a CI runner the whole memory limit; under a cgroup cap the cap less 2.5 GiB, up to 16 GiB; elsewhere 50% of RAM up to 10 GiB; less 704 MiB',
    );
    expect(memoryBudget(machine(16), NO_ENV)).toBe(8 * GiB - PARENT_RESERVE_BYTES);
  });

  test('the sanity ceiling holds even on a budget that would allow more', () => {
    expect(defaultWorkers(256, 1024 * GiB, { [MEMORY_BUDGET_ENV]: '512g' })).toBe(WORKER_CEILING);
  });

  test('a shared suite plans the same width', () => {
    expect(sharedWorkers(8, 16 * GiB, NO_ENV)).toBe(defaultWorkers(8, 16 * GiB, NO_ENV));
  });

  // The public `defaultWorkers` keeps the shape `@ultimat3/cli` exported: cores and bytes in, no
  // local ceiling, the planner's rule — a 4-core 16 GB box plans every core (half less the parent).
  test('the exported width is the planner over the cores and bytes it is handed', () => {
    expect(defaultWorkers(4, 16 * GiB, NO_ENV)).toBe(
      plan({ cpu: cores(4), memory: machine(16) }).workers,
    );
  });

  // An omitted reading is this process's own, its source kept: a cgroup cap is budgeted as a cap,
  // never relabelled as a host's RAM and halved.
  test('an omitted memory reading keeps the detected source', () => {
    const detected = detectMemoryLimit();
    expect(defaultWorkers(4, undefined, NO_ENV)).toBe(
      workerPlan({ cpu: cores(4), memory: detected, coreCap: undefined, env: NO_ENV }).workers,
    );
  });

  // #1468: pinned, so it cannot pass trivially on an uncapped box. A 10 GiB cgroup cap budgets
  // 10 GiB less the margin; relabelled as a 10 GiB host's RAM it would be halved to 5 GiB.
  test('a detected cgroup cap keeps its source when the readings are omitted', () => {
    const cap = { bytes: 10 * GiB, source: 'cgroup' } as const;
    const detect = { cpu: () => ({ cpus: 64, source: 'cgroup' }) as const, memory: () => cap };
    const asCap = workerPlan({ cpu: detect.cpu(), memory: cap, coreCap: undefined, env: NO_ENV });
    const asHost = workerPlan({
      cpu: cores(64),
      memory: machine(10),
      coreCap: undefined,
      env: NO_ENV,
    });
    expect(asCap.workers).toBeGreaterThan(asHost.workers);
    expect(defaultWorkers(undefined, undefined, NO_ENV, detect)).toBe(asCap.workers);
  });

  // The injected CPU reader is the one read, and its cores bound the width: a 3-core cgroup on a box
  // with room in memory for many more plans three workers.
  test('a detected cpu limit is read through the injected reader and bounds the width', () => {
    let reads = 0;
    const detect = {
      cpu: () => {
        reads += 1;
        return { cpus: 3, source: 'cgroup' } as const;
      },
      memory: () => ({ bytes: 64 * GiB, source: 'cgroup' }) as const,
    };
    const p = workerPlan({
      cpu: detect.cpu(),
      memory: detect.memory(),
      coreCap: undefined,
      env: NO_ENV,
    });
    expect(p.boundBy).toBe('cpus');
    expect(p.memoryWorkers).toBeGreaterThan(3);
    reads = 0;
    expect(defaultWorkers(undefined, undefined, NO_ENV, detect)).toBe(3);
    expect(reads).toBe(1);
  });

  // The plan's core ceiling is the box's, not this instant's load: a burst of runnable tasks at
  // startup would otherwise cap the whole run; each batch's lease applies the live cap.
  test('the planned core ceiling counts no runnable load, on a box pinned busy', () => {
    const load = { cores: 64, runnable: 1000 };
    const p = workerPlan({ cpu: cores(64), memory: machine(256), env: NO_ENV, load });
    // The lease WOULD narrow on this reading: the busy floor, below the idle ceiling.
    expect(coreCap(NO_ENV, load.cores, load.runnable)).toBe(BUSY_CORE_FLOOR);
    expect(p.cpuWorkers).toBe(LOCAL_CORE_CAP);
  });

  // Supplied cores below the local ceiling are the ceiling; the runnable count is still ignored.
  test('supplied cores below the local ceiling are used, runnable load is not', () => {
    const load = { cores: LOCAL_CORE_CAP - 1, runnable: 1000 };
    const p = workerPlan({ cpu: cores(64), memory: machine(256), env: NO_ENV, load });
    expect(coreCap(NO_ENV, load.cores, 0)).toBe(LOCAL_CORE_CAP - 1);
    expect(p.cpuWorkers).toBe(LOCAL_CORE_CAP - 1);
    expect(p.cpuWorkers).toBeGreaterThan(BUSY_CORE_FLOOR);
  });

  test('the real machine answers with something runnable', () => {
    expect(availableCpus()).toBeGreaterThanOrEqual(1);
    const workers = defaultWorkers(availableCpus(), undefined, NO_ENV);
    expect(workers).toBeGreaterThanOrEqual(1);
    expect(workers).toBeLessThanOrEqual(availableCpus());
  });
});

describe('unit · the mode: a CI runner bangs the hardware, a shared box keeps a budget', () => {
  const runner = { GITHUB_ACTIONS: 'true' };

  test('mode=ci plans the whole runner: every core, all its memory less the parent', () => {
    const p = workerPlan({ cpu: cores(16), memory: machine(64), coreCap: undefined, env: runner });
    expect(p.mode).toBe('ci');
    expect(p.budgetBytes).toBe(64 * GiB - PARENT_RESERVE_BYTES);
    expect(p.workers).toBe(16);
    expect(limitsLine(p)).toEndWith('mode=ci (full runner)');
  });

  test('mode=shared holds a big box to the 10 GB budget, half the limit below that', () => {
    const big = workerPlan({ cpu: cores(16), memory: machine(64), coreCap: 4, env: NO_ENV });
    expect(big.mode).toBe('shared');
    expect(big.budgetBytes).toBe(SHARED_BUDGET_BYTES - PARENT_RESERVE_BYTES);
    expect(limitsLine(big)).toEndWith('mode=shared (budget 10.0 GB)');
    const small = workerPlan({ cpu: cores(8), memory: machine(10), coreCap: 4, env: NO_ENV });
    expect(small.budgetBytes).toBe(5 * GiB - PARENT_RESERVE_BYTES);
  });

  test('a plain CI=true is a shared box, not a runner', () => {
    expect(workerPlan({ cpu: cores(16), memory: machine(64), env: { CI: 'true' } }).mode).toBe(
      'shared',
    );
  });
});

describe('unit · re-planning against live memory', () => {
  test('a batch narrows to what the machine can grant now, never below one', () => {
    expect(liveWidth(8, 64 * GiB, GiB)).toBe(8);
    expect(liveWidth(8, 3 * GiB + PARENT_RESERVE_BYTES, GiB)).toBe(3);
    expect(liveWidth(8, 0, GiB)).toBe(1);
    expect(liveWidth(8, Number.POSITIVE_INFINITY, GiB)).toBe(8);
  });
});

describe('unit · the width a step line prints', () => {
  test('a run at its plan keeps the plan as the whole story', () => {
    expect(reachedWidth(4, 4, '4 workers (budget 7.8 GB)')).toBe('4 workers (budget 7.8 GB)');
  });

  test('a narrowed run says what ran at once and what was planned, once each', () => {
    const line = reachedWidth(2, 4, '4 workers (budget 7.8 GB)');
    expect(line).toContain('ran 2 at once (peak), planned 4');
    expect(line).toContain(`(${runnableHere('x heavy status')})`);
    expect(line).not.toContain('2 of 4');
    // The cap may be this machine's core limit with nobody else running.
    expect(line).not.toContain('another run');
  });

  test('fewer files than the plan is one worker per file, not "4 of 6"', () => {
    expect(fileBoundWidth(4, '6 workers (budget 7.8 GB)')).toBe(
      '4 workers, one per file (plan: 6 workers (budget 7.8 GB))',
    );
    expect(fileBoundWidth(1, '6 workers (budget 7.8 GB)')).toStartWith('1 worker, one per file');
  });

  test('a step says who decided its width: the caller, the files or the plan', () => {
    const planned = { workers: 6, reason: '6 workers (budget 7.8 GB)' };
    expect(plannedReason(undefined, 8, 3)).toBe('3 workers (--workers)');
    expect(plannedReason(planned, 6, 4)).toBe(fileBoundWidth(4, planned.reason));
    expect(plannedReason(planned, 6, 6)).toBe(planned.reason);
  });
});
