// The memory a run may use: the cgroup's bound (v2 `memory.max`, else v1 `memory.limit_in_bytes`),
// the host's RAM only when no cgroup binds. Both planners read this, so both sides are pinned here.

import { describe, expect, test } from 'bun:test';
import {
  cgroupLimitBytes,
  liveAvailableBytes,
  memoryLimit,
  parseBytes,
  usableMemoryBytes,
} from './memory-limit';

const files = (table: Record<string, string>) => (path: string) => table[path];
const GIB = 2 ** 30;

describe('unit · cgroup v2', () => {
  test('the smallest memory.max along the chain binds, the root included', () => {
    const read = files({
      '/proc/self/cgroup': '0::/a/b\n',
      '/sys/fs/cgroup/memory.max': String(8 * GIB),
      '/sys/fs/cgroup/a/memory.max': String(2 * GIB),
      '/sys/fs/cgroup/a/b/memory.max': 'max\n',
    });
    expect(cgroupLimitBytes(read)).toBe(2 * GIB);
  });
  test('`max` everywhere is unlimited', () => {
    const read = files({ '/proc/self/cgroup': '0::/a\n', '/sys/fs/cgroup/a/memory.max': 'max\n' });
    expect(cgroupLimitBytes(read)).toBeUndefined();
  });
});

describe('unit · cgroup v1', () => {
  test('the memory controller line names the dir that holds memory.limit_in_bytes', () => {
    const read = files({
      '/proc/self/cgroup': '12:cpu,cpuacct:/x\n4:memory:/docker/abc\n1:name=systemd:/x\n',
      '/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes': `${String(10 * GIB)}\n`,
    });
    expect(cgroupLimitBytes(read)).toBe(10 * GIB);
  });
  test('inside the container the namespace shows `/` and the limit is on the mount', () => {
    const read = files({
      '/proc/self/cgroup': '4:memory:/\n',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(6 * GIB),
    });
    expect(cgroupLimitBytes(read)).toBe(6 * GIB);
  });
  test("v1's unlimited sentinel (page-rounded 2^63) is no limit", () => {
    const read = files({
      '/proc/self/cgroup': '4:memory:/\n',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n',
    });
    expect(cgroupLimitBytes(read)).toBeUndefined();
  });
  test('a hybrid host: the v2 bound wins over an unlimited v1 controller', () => {
    const read = files({
      '/proc/self/cgroup': '4:memory:/\n0::/run\n',
      '/sys/fs/cgroup/run/memory.max': String(4 * GIB),
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712',
    });
    expect(cgroupLimitBytes(read)).toBe(4 * GIB);
  });
});

describe('unit · the limit a run plans from', () => {
  test('no cgroup at all falls back to the host figure, and says so', () => {
    expect(cgroupLimitBytes(files({}))).toBeUndefined();
    expect(usableMemoryBytes(16 * GIB, undefined)).toBe(16 * GIB);
    expect(memoryLimit(16 * GIB, undefined)).toEqual({ bytes: 16 * GIB, source: 'machine' });
  });
  test('a cap below the host is the limit, named as the cgroup', () => {
    expect(memoryLimit(45 * GIB, 16 * GIB)).toEqual({ bytes: 16 * GIB, source: 'cgroup' });
    expect(memoryLimit(16 * GIB, 16 * GIB)).toEqual({ bytes: 16 * GIB, source: 'cgroup' });
  });
  test('a cap above the host is still the host: the kernel cannot grant more than exists', () => {
    expect(memoryLimit(8 * GIB, 64 * GIB)).toEqual({ bytes: 8 * GIB, source: 'machine' });
  });
});

describe('unit · the memory a new worker could get now', () => {
  test("a cgroup's headroom is its limit less what it holds, page cache not counted", () => {
    const read = files({
      '/proc/self/cgroup': '0::/run\n',
      '/sys/fs/cgroup/run/memory.max': String(10 * GIB),
      '/sys/fs/cgroup/run/memory.current': String(7 * GIB),
      '/sys/fs/cgroup/run/memory.stat': `anon ${String(4 * GIB)}\nfile ${String(3 * GIB)}\n`,
      '/proc/meminfo': `MemAvailable: ${String(30 * 1024 * 1024)} kB\n`,
    });
    expect(liveAvailableBytes(read)).toBe(6 * GIB);
  });
  test('the machine binds when it has less than the cgroup leaves', () => {
    const read = files({
      '/proc/self/cgroup': '0::/run\n',
      '/sys/fs/cgroup/run/memory.max': String(10 * GIB),
      '/sys/fs/cgroup/run/memory.current': String(1 * GIB),
      '/proc/meminfo': `MemAvailable: ${String(2 * 1024 * 1024)} kB\n`,
    });
    expect(liveAvailableBytes(read)).toBe(2 * GIB);
  });
  test('no cgroup limit and no meminfo: nothing narrows the run', () => {
    expect(liveAvailableBytes(files({}))).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('unit · sizes', () => {
  test('binary units whatever the spelling; anything else is undefined, never a default', () => {
    expect(parseBytes('3g')).toBe(3 * GIB);
    expect(parseBytes('512m')).toBe(512 * 2 ** 20);
    expect(parseBytes('3 tb')).toBeUndefined();
  });
});
