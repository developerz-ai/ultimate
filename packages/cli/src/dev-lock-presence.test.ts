// The dev lock of a container over the same folder: its pid is nobody's here, and its lock is live
// for as long as the kernel says it is held, never by that pid.

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no link, unlink or descriptor-level file API; the lock is claimed with a link.
import { closeSync, linkSync, openSync, writeFileSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { stopDev } from './cmd-stop';
import { preflight } from './dev-lock';
import { clearLock, type DevLock, liveDevLock, lockPath, writtenLock } from './dev-lock-file';
import { startedOf } from './dev-lock-identity';
import {
  claimsOneAtATime,
  containerOf,
  dropPresence,
  heldElsewhere,
  holdPresence,
  lockedHost,
  readHost,
  readLockedHost,
  stopThereFix,
} from './dev-lock-presence';
import { flockBinding } from './heavy-flock';
import { turn, untilTurn } from './runtime-turns-fixture';

const trees = tempTrees();
afterAll(() => trees.dispose());

/** The lock a container's `x dev` wrote in this folder, by the path it has it under. */
const theirs = async (
  pid: number,
): Promise<{ readonly stateDir: string; readonly lock: DevLock }> => {
  const stateDir = join(trees.make('dev-presence-'), '.x');
  const lock: DevLock = {
    pid,
    port: 3000,
    url: 'http://localhost:3000',
    startedAt: '2026-12-29T00:00:00.000Z',
    started: '1',
    host: '9462493f340f',
    command: 'x dev',
  };
  await Bun.write(lockPath(stateDir), JSON.stringify(lock));
  return { stateDir, lock };
};

/** No process has it, and one that does: neither is the one the container meant. */
const PIDS: readonly (readonly [string, number])[] = [
  ['a pid that is nobody`s here', 2 ** 22 + 7],
  ['a pid that is a stranger`s here', process.ppid],
];

const boot = (stateDir: string) =>
  preflight({ stateDir, port: 3055, hostname: 'localhost', portBound: () => false });

describe('unit · the lock of an x dev in a container over this folder', () => {
  test.each(PIDS)('is live while it is held there: %s', async (_name, pid) => {
    const { stateDir, lock } = await theirs(pid);
    await holdPresence(stateDir);
    try {
      const signalled: number[] = [];
      const stop = await stopDev({ stateDir, timeoutMs: 1_000, kill: (at) => signalled.push(at) })
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(stop).toBeUltimateError('X_DEV_STOP_DENIED');
      expect(String((stop as Error).message)).toContain('9462493f340f');
      const second = await boot(stateDir).catch((error: unknown) => error);
      expect(second).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      expect(signalled).toEqual([]);
      // Neither took it: its own `x stop` still finds it.
      expect(writtenLock(stateDir)).toEqual(lock);
    } finally {
      dropPresence(stateDir);
    }
  });

  test('is stale once nothing there holds it: a container that was killed', async () => {
    const { stateDir, lock } = await theirs(PIDS[0]?.[1] ?? 0);
    await holdPresence(stateDir);
    dropPresence(stateDir);
    expect(await heldElsewhere(stateDir, lock)).toBe(false);
    expect((await boot(stateDir)).clearedStale).toBe(true);
    expect(writtenLock(stateDir)?.pid).toBe(process.pid);
    clearLock(stateDir);
  });

  test('a claim is held until the lock is given up, and names its host', async () => {
    const stateDir = join(trees.make('dev-presence-'), '.x');
    const { lock } = await boot(stateDir);
    expect(lock.host).toBeDefined();
    const seenFromAContainer = { ...lock, host: 'elsewhere' };
    expect(await heldElsewhere(stateDir, seenFromAContainer)).toBe(true);
    // The same host judges by the pid, as ever.
    expect(await heldElsewhere(stateDir, lock)).toBe(false);
    clearLock(stateDir);
    expect(await heldElsewhere(stateDir, seenFromAContainer)).toBe(false);
  });

  test('a host is read only as one is spelled: it is printed inside a command', () => {
    expect(readHost('web-1.local')).toBe('web-1.local');
    expect(readHost('a; rm -rf ~')).toBeUndefined();
    expect(readHost(7)).toBeUndefined();
  });

  // `--network host`, and two containers given one `hostname:`: the name is the machine's, or both's.
  test('one host name and another PID namespace is another host', async () => {
    const { stateDir, lock } = await theirs(PIDS[0]?.[1] ?? 0);
    const twin = { ...lock, ...lockedHost(), pidns: '4026532950' };
    await Bun.write(lockPath(stateDir), JSON.stringify(twin));
    await holdPresence(stateDir);
    try {
      expect(await heldElsewhere(stateDir, twin)).toBe(true);
      expect(await boot(stateDir).catch((error: unknown) => error)).toBeUltimateError(
        'X_DEV_ALREADY_RUNNING',
      );
      expect(writtenLock(stateDir)).toEqual(twin);
    } finally {
      dropPresence(stateDir);
    }
  });

  // Two containers of one image number their processes alike: a lock of the other's pid 7 was taken
  // over as this one's own supervisor's, and removed at exit as its own.
  test('a pid of another host is never this process or its supervisor', async () => {
    const { stateDir, lock } = await theirs(process.pid);
    await holdPresence(stateDir);
    const second = await preflight({
      stateDir,
      port: 3055,
      hostname: 'localhost',
      supervisor: process.pid,
      portBound: () => false,
      alive: () => false,
    }).catch((error: unknown) => error);
    expect(second).toBeUltimateError('X_DEV_ALREADY_RUNNING');
    clearLock(stateDir);
    expect(writtenLock(stateDir)).toEqual(lock);
  });

  // The number and the start time of a container's process may both be those of one here.
  test('a process here with the same pid and start is never taken for theirs', async () => {
    const { stateDir, lock } = await theirs(process.pid);
    const twin = { ...lock, pidns: '4026532950', ...(await startedOf(process.pid)) };
    const both = { ...twin, supervisor: { pid: process.pid, ...(await startedOf(process.pid)) } };
    await Bun.write(lockPath(stateDir), JSON.stringify(both));
    const signalled: number[] = [];
    const stop = () => stopDev({ stateDir, timeoutMs: 1_000, kill: (pid) => signalled.push(pid) });
    await holdPresence(stateDir);
    expect(await stop().catch((error: unknown) => error)).toBeUltimateError('X_DEV_STOP_DENIED');
    expect(liveDevLock(stateDir)).toBeUndefined();
    // Killed there: nobody holds it, whoever has its number here.
    dropPresence(stateDir);
    expect((await boot(stateDir)).clearedStale).toBe(true);
    clearLock(stateDir);
    await Bun.write(lockPath(stateDir), JSON.stringify(both));
    expect(await stop()).toMatchObject({ stopped: false });
    expect(signalled).toEqual([]);
  });

  // A laptop's name changes with its network, in the middle of an `x dev`.
  test('a lock of this machine under its earlier name is this machine`s', async () => {
    const { stateDir, lock } = await theirs(process.pid);
    const renamed = {
      ...lock,
      ...lockedHost(),
      host: 'earlier',
      ...(await startedOf(process.pid)),
    };
    const put = () => Bun.write(lockPath(stateDir), JSON.stringify(renamed));
    await put();
    const second = await boot(stateDir).catch((error: unknown) => error);
    expect(second).toBeUltimateError('X_DEV_ALREADY_RUNNING');
    expect((second as { fix: string }).fix).toStartWith('x stop --json ');
    const child = await preflight({
      stateDir,
      port: 3055,
      hostname: 'localhost',
      supervisor: process.pid,
      portBound: () => false,
    });
    expect(child.clearedStale).toBe(false);
    await put();
    clearLock(stateDir);
    expect(writtenLock(stateDir)).toBeUndefined();
  });

  test('the fix runs x stop where the holder is, in the folder it knows it by', () => {
    // `docker exec` takes a name or an id: a container given a `hostname:` answers to neither here.
    expect(
      stopThereFix({ host: 'web', container: 'c0ffeec0ffee', dir: { path: '/work/app/.x' } }),
    ).toStartWith('docker exec -w /work/app c0ffeec0ffee bunx x stop --json');
    expect(stopThereFix({ container: 'c0ffeec0ffee', dir: { path: '/state' } })).toStartWith(
      'docker exec c0ffeec0ffee bunx x stop --json',
    );
    expect(stopThereFix({ host: 'laptop', dir: { path: '/work/app/.x' } })).toBe(
      'x stop --json   # on laptop, in /work/app: no signal from here reaches it',
    );
  });

  test('a container is the one whose /etc/hostname is mounted, never one the machine runs', () => {
    const id = '7d9cf31c0f84fb6d909d5751671b1acae6e66df91eb34d28c4306ccc77a8a843';
    const line = (path: string, at: string) =>
      `712 700 259:2 ${path} ${at} rw,relatime - ext4 /dev/sda rw`;
    expect(
      containerOf(
        `700 1 0:52 / / rw - overlay\n${line(`/var/lib/docker/containers/${id}/hostname`, '/etc/hostname')}\n`,
      ),
    ).toBe('7d9cf31c0f84');
    expect(containerOf(line(`/overlay-containers/${id}/userdata/hostname`, '/etc/hostname'))).toBe(
      '7d9cf31c0f84',
    );
    expect(containerOf(line('/', `/var/lib/docker/containers/${id}/mounts/shm`))).toBeUndefined();
    expect(containerOf('')).toBeUndefined();
  });

  test('what a lock says of its host is read only as it is spelled', () => {
    const own = lockedHost();
    expect(readLockedHost({ ...own })).toEqual(own);
    expect(readLockedHost({ host: 'a b', pidns: '1; id', container: '$(id)' })).toEqual({});
  });
});

describe('unit · one claim, judgement or clear of the lock at a time', () => {
  test('a lock published and not yet held is waited for, never cleared', async () => {
    const { stateDir, lock } = await theirs(PIDS[0]?.[1] ?? 0);
    const asked: Promise<unknown>[] = [];
    const binding = await flockBinding();
    if (!binding.ok) expect.unreachable(binding.reason);
    const locks = spyOn(binding, 'tryLock');
    /** Everybody who asked for the guard and was turned away, by descriptor. */
    const turnedAway = () =>
      new Set(locks.mock.calls.flatMap(([fd], at) => (locks.mock.results[at]?.value ? [] : [fd])));
    // The container, between its link and its hold.
    await claimsOneAtATime(stateDir, async () => {
      asked.push(
        boot(stateDir).catch((error: unknown) => error),
        stopDev({ stateDir, timeoutMs: 1_000 }).catch((error: unknown) => error),
      );
      await untilTurn(() => turnedAway().size === 2, 'x dev and x stop wait for it', 100_000);
      expect(writtenLock(stateDir)).toEqual(lock);
      await holdPresence(stateDir);
    }).finally(() => locks.mockRestore());
    try {
      const [second, stop] = await Promise.all(asked);
      expect(second).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      expect(stop).toBeUltimateError('X_DEV_STOP_DENIED');
      expect(writtenLock(stateDir)).toEqual(lock);
    } finally {
      dropPresence(stateDir);
    }
  });

  test('x stop leaves the claim a container made once the x dev here was gone', async () => {
    const { stateDir, lock } = await theirs(PIDS[0]?.[1] ?? 0);
    const running = { ...lock, ...lockedHost(), pid: 4242, started: undefined };
    await Bun.write(lockPath(stateDir), JSON.stringify(running));
    let runs = true;
    // The container's `x dev`, claimed and held in the meantime.
    await holdPresence(stateDir);
    try {
      const stopped = await stopDev({
        stateDir,
        timeoutMs: 1_000,
        alive: (pid) => runs && pid === 4242,
        kill: () => {
          runs = false;
          writeFileSync(lockPath(stateDir), JSON.stringify(lock));
        },
      });
      expect(stopped).toMatchObject({ stopped: true, pid: 4242 });
      expect(writtenLock(stateDir)).toEqual(lock);
    } finally {
      dropPresence(stateDir);
    }
  });

  test('the claim is published with the others shut out', async () => {
    const stateDir = join(trees.make('dev-presence-'), '.x');
    const binding = await flockBinding();
    const free: boolean[] = [];
    const guardIsFree = (): boolean => {
      const fd = openSync(join(stateDir, 'dev.lock.claim'), 'a');
      try {
        return !binding.ok || binding.tryLock(fd);
      } finally {
        closeSync(fd);
      }
    };
    await preflight({
      stateDir,
      port: 3055,
      hostname: 'localhost',
      portBound: () => false,
      files: {
        write: writeFileSync,
        link: (from, to) => {
          linkSync(from, to);
          free.push(guardIsFree());
        },
      },
    });
    expect(free).toEqual([!binding.ok]);
    expect(guardIsFree()).toBe(true);
    clearLock(stateDir);
  });

  // `docker pause` in the middle of a claim. Gone around, the claim made meanwhile was taken for a
  // stale one by the paused process, still inside its own turn, and both booted.
  test('beside a claim that was stopped half way nothing is claimed, judged or cleared', async () => {
    const { stateDir, lock } = await theirs(PIDS[0]?.[1] ?? 0);
    const empty = join(trees.make('dev-presence-'), '.x');
    await Bun.write(join(empty, '.keep'), '');
    // The whole wait, a turn for each of its pauses.
    const pause = spyOn(Bun, 'sleep').mockImplementation(turn);
    try {
      for (const [dir, left] of [
        [stateDir, lock],
        [empty, undefined],
      ] as const) {
        await claimsOneAtATime(dir, async () => {
          const refused = await boot(dir).catch((error: unknown) => error);
          expect(refused).toBeUltimateError('X_DEV_ALREADY_RUNNING');
          expect((refused as { fix: string }).fix).toStartWith('docker ps --filter status=paused ');
        });
        expect(writtenLock(dir)).toEqual(left);
      }
      await claimsOneAtATime(stateDir, async () => {
        const stop = stopDev({ stateDir, timeoutMs: 1_000 }).catch((error: unknown) => error);
        expect(await stop).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      });
      expect(writtenLock(stateDir)).toEqual(lock);
    } finally {
      pause.mockRestore();
    }
  });
});
