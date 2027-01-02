// The kernel's own count of what it ended for memory, in both cgroup versions.

import { describe, expect, test } from 'bun:test';
import { exec } from './exec';
import { memoryKills, watchMemoryKills } from './memory-kills';

const V2 = '30 24 0:26 / /sys/fs/cgroup rw,nosuid shared:4 - cgroup2 cgroup2 rw';
const V1 = '41 30 0:35 / /sys/fs/cgroup/memory rw,nosuid shared:20 - cgroup cgroup rw,memory';
const events = (kills: number): string =>
  `low 0\nhigh 0\nmax 37\noom 9\noom_kill ${String(kills)}\noom_group_kill 4\n`;

/** A fake `/proc` and `/sys`, whose files a test changes between two reads. */
const machine = (files: Record<string, string>) => ({
  files,
  read: (path: string): string | undefined =>
    Object.hasOwn(files, path) ? files[path] : undefined,
});

describe('unit · what the kernel ended for memory', () => {
  test('v2: this process`s own group, whose count holds those below it', () => {
    const { files, read } = machine({
      '/proc/self/mountinfo': V2,
      '/proc/self/cgroup': '0::/app/gate\n',
      '/sys/fs/cgroup/app/memory.events': events(7),
      '/sys/fs/cgroup/app/gate/memory.events': events(2),
    });
    expect(memoryKills(read)).toBe(2);
    const since = watchMemoryKills(read);
    expect(since()).toBe(0);
    files['/sys/fs/cgroup/app/gate/memory.events'] = events(5);
    expect(since()).toBe(3);
  });

  test('v1: the memory controller`s own hierarchy', () => {
    const { read } = machine({
      '/proc/self/mountinfo': V1,
      '/proc/self/cgroup': '5:memory:/app\n',
      '/sys/fs/cgroup/memory/app/memory.oom_control':
        'oom_kill_disable 0\nunder_oom 0\noom_kill 3\n',
    });
    expect(memoryKills(read)).toBe(3);
  });

  test('where nobody counts, nothing was ended', () => {
    const { read } = machine({});
    expect(memoryKills(read)).toBeUndefined();
    expect(watchMemoryKills(read)()).toBe(0);
  });

  test('a command that fails by itself is not said to be short of memory', async () => {
    const failed = await exec([process.execPath, '-e', 'process.exit(3)'], {
      cwd: import.meta.dir,
    });
    expect(failed.code).toBe(3);
    expect(Object.keys(failed)).not.toContain('memoryKills');
  });
});
