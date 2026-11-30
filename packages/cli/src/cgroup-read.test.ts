// Where this process's cgroup directories are: read from `/proc/self/mountinfo`, never assumed, so a
// v1 controller mounted under its joint name (`cpu,cpuacct`) or a namespaced root is still found.

import { describe, expect, test } from 'bun:test';
import { v1Chain, v2Chain } from './cgroup-read';

const files = (table: Record<string, string>) => (path: string) => table[path];
const V2 = '30 24 0:26 / /sys/fs/cgroup rw,nosuid shared:4 - cgroup2 cgroup2 rw\n';

describe('unit · cgroup mounts', () => {
  test('v1: a joint `cpu,cpuacct` mount with no `cpu` alias is found by its super options', () => {
    const read = files({
      '/proc/self/mountinfo':
        '36 25 0:31 / /sys/fs/cgroup/cpu,cpuacct rw,nosuid shared:15 - cgroup cgroup rw,cpu,cpuacct\n',
    });
    expect(v1Chain(['4:cpu,cpuacct:/docker/x'], 'cpu', read)).toEqual([
      '/sys/fs/cgroup/cpu,cpuacct',
      '/sys/fs/cgroup/cpu,cpuacct/docker',
      '/sys/fs/cgroup/cpu,cpuacct/docker/x',
    ]);
  });

  test("a mount whose root is the process's own cgroup walks from the mount, not the host path", () => {
    const read = files({
      '/proc/self/mountinfo':
        '40 30 0:27 /docker/x /sys/fs/cgroup/memory ro - cgroup cgroup rw,memory\n',
    });
    expect(v1Chain(['5:memory:/docker/x'], 'memory', read)).toEqual(['/sys/fs/cgroup/memory']);
  });

  test('v2: the unified mount, wherever it is, and an escaped space in its path', () => {
    const read = files({
      '/proc/self/mountinfo': '30 24 0:26 / /run/my\\040cg rw - cgroup2 cgroup2 rw\n',
    });
    expect(v2Chain(['0::/a'], read)).toEqual(['/run/my cg', '/run/my cg/a']);
    expect(v2Chain(['0::/a'], files({ '/proc/self/mountinfo': V2 }))).toEqual([
      '/sys/fs/cgroup',
      '/sys/fs/cgroup/a',
    ]);
  });

  // A bind of an unrelated subtree listed before the full mount must not be read for `/jobs/build`.
  test('of several mounts, the one whose root covers the process is read', () => {
    const read = files({
      '/proc/self/mountinfo': [
        '50 24 0:26 /other /mnt/other rw - cgroup2 cgroup2 rw',
        '30 24 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw',
      ].join('\n'),
    });
    expect(v2Chain(['0::/jobs/build'], read)).toEqual([
      '/sys/fs/cgroup',
      '/sys/fs/cgroup/jobs',
      '/sys/fs/cgroup/jobs/build',
    ]);
  });

  // With `/` and `/jobs/build` both mounted, the widest is walked: `/jobs`, where a tighter cap can
  // sit, stays in the chain.
  test('of two covering mounts, the widest is walked so every ancestor stays in the chain', () => {
    const read = files({
      '/proc/self/mountinfo': [
        '51 24 0:26 /jobs/build /mnt/build rw - cgroup2 cgroup2 rw',
        '30 24 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw',
      ].join('\n'),
    });
    expect(v2Chain(['0::/jobs/build'], read)).toEqual([
      '/sys/fs/cgroup',
      '/sys/fs/cgroup/jobs',
      '/sys/fs/cgroup/jobs/build',
    ]);
  });

  test('no mount for the hierarchy is no chain', () => {
    expect(v2Chain(['0::/a'], files({}))).toBeUndefined();
    expect(
      v1Chain(['4:cpu,cpuacct:/x'], 'cpu', files({ '/proc/self/mountinfo': V2 })),
    ).toBeUndefined();
  });
});
