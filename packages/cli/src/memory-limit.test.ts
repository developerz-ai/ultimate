// The memory a run may use: the cgroup's bound (v2 `memory.max`, else v1 `memory.limit_in_bytes`),
// the host's RAM only when no cgroup binds. Both planners read this, so both sides are pinned here.

import { describe, expect, test } from 'bun:test';
import {
  cgroupLimit,
  cgroupLimitBytes,
  liveAvailableBytes,
  memoryLimit,
  parseBytes,
} from './memory-limit';

const GIB = 2 ** 30;
/** The mounts a host with both hierarchies shows: v2 unified, v1 memory under its own name. */
const MOUNTS = [
  '30 24 0:26 / /sys/fs/cgroup rw,nosuid shared:4 - cgroup2 cgroup2 rw',
  '41 30 0:35 / /sys/fs/cgroup/memory rw,nosuid shared:20 - cgroup cgroup rw,memory',
].join('\n');
/** A fake `/proc` and `/sys`; the mounts are present unless the table says otherwise. */
const files =
  (table: Record<string, string>) =>
  (path: string): string | undefined =>
    path === '/proc/self/mountinfo' && !Object.hasOwn(table, path) ? MOUNTS : table[path];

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
  // Past `memory.high` the kernel throttles instead of killing: a gate planned on `memory.max` crawls.
  test('memory.high binds where it is the lower, at whichever level sets it', () => {
    const read = (table: Record<string, string>) =>
      cgroupLimitBytes(files({ '/proc/self/cgroup': '0::/a/b\n', ...table }));
    const [A, B] = ['/sys/fs/cgroup/a', '/sys/fs/cgroup/a/b'];
    expect(
      read({ [`${B}/memory.max`]: String(8 * GIB), [`${B}/memory.high`]: String(6 * GIB) }),
    ).toBe(6 * GIB);
    // An ancestor's soft limit under the leaf's hard one, and a hard one under a soft one.
    expect(
      read({ [`${A}/memory.high`]: String(3 * GIB), [`${B}/memory.max`]: String(8 * GIB) }),
    ).toBe(3 * GIB);
    expect(
      read({ [`${A}/memory.high`]: String(9 * GIB), [`${B}/memory.max`]: String(8 * GIB) }),
    ).toBe(8 * GIB);
    // `memory.high` alone is a limit; `max` in it is none.
    expect(read({ [`${B}/memory.high`]: String(4 * GIB), [`${B}/memory.max`]: 'max\n' })).toBe(
      4 * GIB,
    );
    expect(read({ [`${B}/memory.high`]: 'max\n', [`${B}/memory.max`]: 'max\n' })).toBeUndefined();
  });
  test('the limit says which file set it, on a tie the one that kills', () => {
    const file = (max: number, high: number) =>
      cgroupLimit(
        files({
          '/proc/self/cgroup': '0::/a\n',
          '/sys/fs/cgroup/a/memory.max': String(max * GIB),
          '/sys/fs/cgroup/a/memory.high': String(high * GIB),
        }),
      );
    expect(file(8, 6)).toEqual({ bytes: 6 * GIB, file: 'memory.high' });
    expect(file(6, 8)).toEqual({ bytes: 6 * GIB, file: 'memory.max' });
    expect(file(6, 6)).toEqual({ bytes: 6 * GIB, file: 'memory.max' });
    expect(memoryLimit(45 * GIB, 6 * GIB, 'memory.high')).toEqual({
      bytes: 6 * GIB,
      source: 'cgroup',
      file: 'memory.high',
    });
    expect(memoryLimit(4 * GIB, 6 * GIB, 'memory.high')).toEqual({
      bytes: 4 * GIB,
      source: 'machine',
    });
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
    expect(cgroupLimit(read)?.file).toBe('memory.limit_in_bytes');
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
  // `undefined` is "no cgroup cap", never "read the real one": this test must pass inside a cap.
  test('no cgroup at all falls back to the host figure, and says so', () => {
    expect(cgroupLimitBytes(files({}))).toBeUndefined();
    expect(memoryLimit(16 * GIB, cgroupLimitBytes(files({})))).toEqual({
      bytes: 16 * GIB,
      source: 'machine',
    });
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
  test('headroom is counted to memory.high when that is the lower', () => {
    const read = files({
      '/proc/self/cgroup': '0::/run\n',
      '/sys/fs/cgroup/run/memory.max': String(10 * GIB),
      '/sys/fs/cgroup/run/memory.high': String(8 * GIB),
      '/sys/fs/cgroup/run/memory.current': String(5 * GIB),
      '/proc/meminfo': `MemAvailable: ${String(30 * 1024 * 1024)} kB\n`,
    });
    expect(liveAvailableBytes(read)).toBe(3 * GIB);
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
  // tmpfs pages count in `file` but are never reclaimed without swap: they stay charged.
  test('shared memory (tmpfs) in the cache is not counted as free', () => {
    const read = files({
      '/proc/self/cgroup': '0::/run\n',
      '/sys/fs/cgroup/run/memory.max': String(10 * GIB),
      '/sys/fs/cgroup/run/memory.current': String(7 * GIB),
      '/sys/fs/cgroup/run/memory.stat': `anon ${String(1 * GIB)}\nfile ${String(6 * GIB)}\nshmem ${String(6 * GIB)}\n`,
      '/proc/meminfo': `MemAvailable: ${String(30 * 1024 * 1024)} kB\n`,
    });
    expect(liveAvailableBytes(read)).toBe(3 * GIB);
  });
  test('a v1 memory cgroup constrains the next batch too', () => {
    const read = files({
      '/proc/self/cgroup': '4:memory:/run\n',
      '/sys/fs/cgroup/memory/run/memory.limit_in_bytes': String(8 * GIB),
      '/sys/fs/cgroup/memory/run/memory.usage_in_bytes': String(7 * GIB),
      '/sys/fs/cgroup/memory/run/memory.stat': 'total_cache 0\ntotal_shmem 0\n',
      '/proc/meminfo': `MemAvailable: ${String(30 * 1024 * 1024)} kB\n`,
    });
    expect(liveAvailableBytes(read)).toBe(1 * GIB);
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
