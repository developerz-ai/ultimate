// The cores a run may use: a cgroup CPU quota (v2 `cpu.max`, else v1 `cfs_quota_us`) rounded up,
// the machine's parallelism only when no quota binds.

import { describe, expect, test } from 'bun:test';
import { cgroupCpuQuota, cpuLimit } from './cpu-limit';

const files = (table: Record<string, string>) => (path: string) => table[path];

describe('unit · the cgroup CPU quota', () => {
  test('v2: quota over period, rounded up, the smallest along the chain', () => {
    const read = files({
      '/proc/self/cgroup': '0::/a/b\n',
      '/sys/fs/cgroup/a/cpu.max': '600000 100000\n',
      '/sys/fs/cgroup/a/b/cpu.max': '250000 100000\n',
    });
    expect(cgroupCpuQuota(read)).toBe(3);
  });
  test('v2: `max` is no quota', () => {
    const read = files({
      '/proc/self/cgroup': '0::/a\n',
      '/sys/fs/cgroup/a/cpu.max': 'max 100000',
    });
    expect(cgroupCpuQuota(read)).toBeUndefined();
  });
  test('v1: cfs_quota_us over cfs_period_us; -1 is no quota', () => {
    const quota = files({
      '/proc/self/cgroup': '3:cpu,cpuacct:/docker/x\n',
      '/sys/fs/cgroup/cpu/docker/x/cpu.cfs_quota_us': '200000\n',
      '/sys/fs/cgroup/cpu/docker/x/cpu.cfs_period_us': '100000\n',
    });
    expect(cgroupCpuQuota(quota)).toBe(2);
    const unlimited = files({
      '/proc/self/cgroup': '3:cpu,cpuacct:/\n',
      '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1\n',
      '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000\n',
    });
    expect(cgroupCpuQuota(unlimited)).toBeUndefined();
  });
  test('no cgroup is no quota', () => {
    expect(cgroupCpuQuota(files({}))).toBeUndefined();
  });
});

describe('unit · the cores a plan sizes from', () => {
  test('a quota below the machine binds, named as the cgroup', () => {
    expect(cpuLimit(12, 4)).toEqual({ cpus: 4, source: 'cgroup' });
    // The runtime may already report the quota as the machine's count: still the cgroup's.
    expect(cpuLimit(4, 4)).toEqual({ cpus: 4, source: 'cgroup' });
  });
  test('no quota, or one above the machine, is the machine', () => {
    expect(cpuLimit(12, undefined)).toEqual({ cpus: 12, source: 'machine' });
    expect(cpuLimit(8, 16)).toEqual({ cpus: 8, source: 'machine' });
  });
  test('never below one core', () => {
    expect(cpuLimit(0, undefined).cpus).toBe(1);
  });
});
