// The one memory budget every pool sizes from: the tests inject both readings, so none of them
// depends on the cgroup or CPU count of the machine running them.

import { describe, expect, test } from 'bun:test';
import {
  laneAllowances,
  memoryBudget,
  POOL_UNIT_BYTES,
  widths,
  withinLane,
} from './concurrency-budget';
import type { MemoryLimit } from './memory-limit';
import { MEMORY_BUDGET_ENV, PARENT_RESERVE_BYTES, WORKER_BYTES } from './test-workers';

const GIB = 1024 ** 3;
const NO_ENV: Readonly<Record<string, string | undefined>> = {};
const machine = (gib: number): MemoryLimit => ({ bytes: gib * GIB, source: 'machine' });
const cgroup = (gib: number): MemoryLimit => ({ bytes: gib * GIB, source: 'cgroup' });

/** Every pool width with both readings injected: no test reads this machine's cgroup. */
const sized = (env: typeof NO_ENV, cpus: number, limit: MemoryLimit, host = 64 * GIB) => {
  const budget = memoryBudget(env, cpus, limit, host);
  return widths({
    env,
    cpu: { cpus, source: 'machine' },
    memory: limit,
    budget,
  });
};

describe('one usable memory envelope', () => {
  test('unlimited cgroup uses the bounded local share and still reserves the parent', () => {
    expect(memoryBudget({}, 32, machine(64), 64 * GIB).availableBytes).toBe(
      10 * GIB - PARENT_RESERVE_BYTES,
    );
    expect(memoryBudget({}, 32, cgroup(256), 64 * GIB).cgroupLimited).toBe(false);
  });

  test('an oversized override cannot spend the reserve, local share or hard cap', () => {
    const env = { [MEMORY_BUDGET_ENV]: '128g' };
    expect(memoryBudget(env, 32, cgroup(8), 64 * GIB)).toEqual(
      memoryBudget({}, 32, cgroup(8), 64 * GIB),
    );
    expect(memoryBudget({ ...env, CI: 'true' }, 32, cgroup(48), 64 * GIB).availableBytes).toBe(
      16 * GIB - PARENT_RESERVE_BYTES,
    );
    expect(
      memoryBudget({ [MEMORY_BUDGET_ENV]: '1g' }, 32, cgroup(8), 64 * GIB).availableBytes,
    ).toBe(GIB);
  });

  // The `manifest` step's test-source `tsc` measures 3.6-3.9 GB (CI, five runs, 2026-12-21) and was
  // booked at 1.5: a 6 GB cap ran two at once.
  test('two compilers run at once only where two measured peaks fit', () => {
    const heaviest = 3_860 * 2 ** 20;
    for (const env of [NO_ENV, { GITLAB_CI: 'true' }]) {
      expect(sized(env, 8, cgroup(6)).compiler).toBe(1);
      for (let gib = 2; gib <= 32; gib += 1) {
        const { compiler } = sized(env, 32, cgroup(gib));
        if (compiler > 1) expect(compiler * heaviest).toBeLessThanOrEqual(gib * GIB);
      }
    }
  });

  test('the compiler and suite share actually admitted bytes, including in-process callers', () => {
    const memory = cgroup(16);
    const bytes = memoryBudget({}, 16, memory, 64 * GIB).availableBytes;
    const [compiler, suite] = laneAllowances(bytes, [POOL_UNIT_BYTES.compiler, WORKER_BYTES]);
    const compilers = withinLane(compiler ?? 0, () => sized({}, 16, memory).compiler);
    const workers = withinLane(suite ?? 0, () => sized({}, 16, memory).testWorkers);
    expect(compilers * POOL_UNIT_BYTES.compiler + workers * WORKER_BYTES).toBeLessThanOrEqual(
      bytes,
    );
    expect(compilers).toBeGreaterThan(1);
    expect(laneAllowances(2 * GIB, [POOL_UNIT_BYTES.compiler, WORKER_BYTES])).toEqual([]);
  });

  test('an untagged nested lane retains its ancestor allowance and runs one bundler', () => {
    withinLane(3 * GIB, () =>
      withinLane(6 * GIB, () => {
        const memory = machine(64);
        expect(memoryBudget(NO_ENV, 16, memory, 64 * GIB).availableBytes).toBe(3 * GIB);
        expect(sized(NO_ENV, 16, memory).bundler).toBe(1);
      }),
    );
  });

  test('a memory-rich lane admits another compiler only after four more cores', () => {
    const memory = machine(64);
    expect(sized(NO_ENV, 4, memory).compiler).toBe(1);
    expect(sized(NO_ENV, 7, memory).compiler).toBe(1);
    expect(sized(NO_ENV, 8, memory).compiler).toBe(2);
  });

  test('cores bound a roomy lane; unrelated invalid worker flags do not stop a build', () => {
    const pools = sized({ ULTIMATE_TEST_MAX_WORKERS: 'invalid' }, 2, machine(128));
    expect(pools.compiler).toBe(1);
    expect(pools.bundler).toBe(2);
    expect(() => pools.testWorkers).toThrow();
    expect(sized({ ULTIMATE_VERIFY_STEP: 'unit@outer' }, 8, machine(128)).bundler).toBe(1);
  });
});
