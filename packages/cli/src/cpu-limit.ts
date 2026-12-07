// The cores this process may really use: a cgroup CPU quota when one binds, else the machine's
// parallelism. A container with `--cpus 2` on a 64-core host plans two, not sixty-four.

// why: Bun ships no CPU-count primitive; `availableParallelism` is the machine's figure.
import { availableParallelism, cpus } from 'node:os';
import type { ReadFile } from './cgroup-read';
import { cgroupLines, numeric, readOrNothing, smallest, v1Chain, v2Chain } from './cgroup-read';

/** `quota / period` cores, rounded up: 2.5 cores of quota keep three workers busy. */
const cores = (quota: number | undefined, period: number | undefined): number | undefined =>
  quota === undefined || period === undefined || period === 0
    ? undefined
    : Math.max(1, Math.ceil(quota / period));

/** v2 `cpu.max` is `<quota> <period>`, or `max <period>` for none. */
const v2Quota = (lines: readonly string[], read: ReadFile): number | undefined =>
  smallest(
    (v2Chain(lines, read) ?? []).map((dir) => {
      const [quota, period] = (read(`${dir}/cpu.max`) ?? '').trim().split(/\s+/);
      return cores(numeric(quota), numeric(period));
    }),
  );

/** v1: `cpu.cfs_quota_us` is `-1` for none, which `numeric` already refuses. */
const v1Quota = (lines: readonly string[], read: ReadFile): number | undefined =>
  smallest(
    (v1Chain(lines, 'cpu', read) ?? []).map((dir) =>
      cores(numeric(read(`${dir}/cpu.cfs_quota_us`)), numeric(read(`${dir}/cpu.cfs_period_us`))),
    ),
  );

/** The binding cgroup CPU quota in whole cores; `undefined` when none caps this process. */
export function cgroupCpuQuota(read: ReadFile = readOrNothing): number | undefined {
  const lines = cgroupLines(read);
  return smallest([v2Quota(lines, read), v1Quota(lines, read)]);
}

/** The machine's cores: navigator first (the runtime's own answer), `cpus()` where it cannot. */
export function machineCpus(): number {
  const hinted = typeof navigator === 'undefined' ? Number.NaN : navigator.hardwareConcurrency;
  if (Number.isFinite(hinted) && hinted > 0) return Math.trunc(hinted);
  return Math.max(availableParallelism(), cpus().length);
}

export interface CpuLimit {
  readonly cpus: number;
  readonly source: 'cgroup' | 'machine';
}

/** The cores from the two readings: no default, so `undefined` always means "no quota". */
export const cpuLimit = (machine: number, quota: number | undefined): CpuLimit =>
  quota !== undefined && quota <= machine
    ? { cpus: quota, source: 'cgroup' }
    : { cpus: Math.max(1, Math.trunc(machine)), source: 'machine' };

/** This process's own cores: the machine's and the cgroup's quota, read now. */
export const detectCpuLimit = (read: ReadFile = readOrNothing): CpuLimit =>
  cpuLimit(machineCpus(), cgroupCpuQuota(read));
