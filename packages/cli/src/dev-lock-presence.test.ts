// The dev lock of a container over the same folder: its pid is nobody's here, and its lock is live
// for as long as the kernel says the folder is held, never by that pid.

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no link and no descriptor-level file API; the lock is claimed with a link.
import {
  chmodSync,
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { stopDev } from './cmd-stop';
import { preflight } from './dev-lock';
import { clearLock, type DevLock, liveDevLock, lockPath, writtenLock } from './dev-lock-file';
import { startedOf } from './dev-lock-identity';
import {
  containerOf,
  lockedHost,
  machineId,
  machineIn,
  PRESENCE_FILE,
  pidsAreHere,
  presenceHeld,
  readLockedHost,
  stopThereFix,
} from './dev-lock-presence';
import { flockBinding } from './heavy-flock';
import { turn } from './runtime-turns-fixture';

const trees = tempTrees();
afterAll(() => trees.dispose());
const folder = (): string => join(trees.make('dev-presence-'), '.x');

/** A container's machine: this boot or another, and a PID namespace of its own. */
const ELSEWHERE = { host: '9462493f340f', machine: '7a0e-another-boot/4026532950' };

/** The lock an `x dev` wrote in this folder: a container's, unless `says` tells otherwise. */
const theirs = async (pid: number, says: Partial<DevLock> = { started: '1', ...ELSEWHERE }) => {
  const stateDir = folder();
  const lock: DevLock = {
    pid,
    port: 3000,
    url: 'http://localhost:3000',
    startedAt: '2026-12-29T00:00:00.000Z',
    command: 'x dev',
    ...says,
  };
  await Bun.write(lockPath(stateDir), JSON.stringify(lock));
  return { stateDir, lock };
};

/** Another process that has the folder, as the kernel tells it: a descriptor this one did not take. */
async function heldByAnother(stateDir: string, file = PRESENCE_FILE): Promise<Disposable> {
  const binding = await flockBinding();
  if (!binding.ok) expect.unreachable(binding.reason);
  await Bun.write(join(stateDir, file), '');
  const fd = openSync(join(stateDir, file), 'a');
  expect(binding.tryLock(fd)).toBe(true);
  return { [Symbol.dispose]: () => closeSync(fd) };
}

/** No process has it, a stranger does, and this process has it and its start time. */
const PIDS: readonly (readonly [string, number])[] = [
  ['a pid that is nobody`s here', 2 ** 22 + 7],
  ['a pid that is a stranger`s here', process.ppid],
  ['this very pid and start time', process.pid],
];

const boot = (stateDir: string, over: Partial<Parameters<typeof preflight>[0]> = {}) =>
  preflight({ stateDir, port: 3055, hostname: 'localhost', portBound: () => false, ...over });
const refusal = (work: Promise<unknown>) =>
  work.then(() => undefined).catch((error: unknown) => error as { cause: string; fix: string });

describe('unit · the lock of an x dev in a container over this folder', () => {
  test.each(PIDS)('is live while the folder is held there: %s', async (_name, pid) => {
    const { stateDir, lock } = await theirs(pid, { ...ELSEWHERE, ...(await startedOf(pid)) });
    using _there = await heldByAnother(stateDir);
    const signalled: number[] = [];
    const kill = (at: number) => signalled.push(at);
    const stop = await refusal(stopDev({ stateDir, timeoutMs: 1_000, kill }));
    expect(stop).toBeUltimateError('X_DEV_STOP_DENIED');
    expect(stop?.cause).toContain('9462493f340f');
    // A supervisor numbered alike is no supervisor of this one's.
    for (const supervisor of [undefined, pid]) {
      expect(await refusal(boot(stateDir, { supervisor }))).toBeUltimateError(
        'X_DEV_ALREADY_RUNNING',
      );
    }
    expect(signalled).toEqual([]);
    expect(liveDevLock(stateDir)).toBeUndefined();
    // Neither took it, and an exit here does not remove it: its own `x stop` still finds it.
    clearLock(stateDir);
    expect(writtenLock(stateDir)).toEqual(lock);
  });

  test.each(PIDS)('is stale once nobody holds the folder: %s', async (_name, pid) => {
    const { stateDir } = await theirs(pid, { ...ELSEWHERE, ...(await startedOf(pid)) });
    const signalled: number[] = [];
    const kill = (at: number) => signalled.push(at);
    expect(await stopDev({ stateDir, timeoutMs: 1_000, kill })).toEqual({ stopped: false });
    expect(signalled).toEqual([]);
    expect((await boot(stateDir)).clearedStale).toBe(true);
    expect(writtenLock(stateDir)?.pid).toBe(process.pid);
    clearLock(stateDir);
  });

  // Root's, as a container makes it: 0644, and this user may only read it. Run by root, who may write it,
  // the same holds.
  test('a hold on a file only its owner may write is seen', async () => {
    const { stateDir, lock } = await theirs(2 ** 22 + 7);
    {
      using _there = await heldByAnother(stateDir);
      chmodSync(join(stateDir, PRESENCE_FILE), 0o444);
      expect(await refusal(stopDev({ stateDir, timeoutMs: 1_000 }))).toBeUltimateError(
        'X_DEV_STOP_DENIED',
      );
      expect(await refusal(boot(stateDir))).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      expect(writtenLock(stateDir)).toEqual(lock);
    }
    // Once it is gone the folder is taken by that same file.
    expect((await boot(stateDir)).clearedStale).toBe(true);
    expect(await presenceHeld(stateDir)).toBe(true);
    clearLock(stateDir);
  });

  test('a hold that cannot be asked about is not read as none: refused, with the way out', async () => {
    const { stateDir, lock } = await theirs(2 ** 22 + 7);
    // Any error but "no such file": a link to itself opens for nobody.
    symlinkSync(PRESENCE_FILE, join(stateDir, PRESENCE_FILE));
    for (const work of [() => stopDev({ stateDir, timeoutMs: 1_000 }), () => boot(stateDir)]) {
      const refused = await refusal(work());
      expect(refused).toBeUltimateError('X_DEV_LOCK_UNREADABLE');
      expect(refused?.fix).toStartWith(`cat ${lockPath(stateDir)} `);
    }
    expect(writtenLock(stateDir)).toEqual(lock);
  });

  test('x stop leaves the claim a container made once the x dev here was gone', async () => {
    const { stateDir, lock } = await theirs(PIDS[0]?.[1] ?? 0);
    const running = { ...lock, ...lockedHost(), pid: 4242, started: undefined };
    await Bun.write(lockPath(stateDir), JSON.stringify(running));
    let runs = true;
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
  });
});

describe('unit · the folder is held before a lock says so', () => {
  test('when the lock appears its writer has the folder, and until it is gone', async () => {
    const stateDir = folder();
    const held: boolean[] = [];
    await boot(stateDir, {
      files: {
        write: writeFileSync,
        link: (from, to) => {
          linkSync(from, to);
          // Asked as another process would, in the instant the lock is there.
          const fd = openSync(join(stateDir, PRESENCE_FILE), 'a');
          held.push(!locks(fd));
          closeSync(fd);
        },
      },
    });
    expect(held).toEqual([true]);
    expect(await presenceHeld(stateDir)).toBe(true);
    clearLock(stateDir);
    expect(await presenceHeld(stateDir)).toBe(false);
    expect(writtenLock(stateDir)).toBeUndefined();
  });

  test('a boot that is refused gives the folder back', async () => {
    const { stateDir } = await theirs(process.pid, {
      ...lockedHost(),
      ...(await startedOf(process.pid)),
    });
    expect(await refusal(boot(stateDir))).toBeUltimateError('X_DEV_ALREADY_RUNNING');
    expect(await presenceHeld(stateDir)).toBe(false);
  });

  // A container paused between the two, or a lock deleted by hand under a running `x dev`.
  test('held with no lock that says by whom: refused, and nothing is claimed', async () => {
    const stateDir = folder();
    using _there = await heldByAnother(stateDir);
    const pause = spyOn(Bun, 'sleep').mockImplementation(turn);
    try {
      const refused = await refusal(boot(stateDir));
      expect(refused).toBeUltimateError('X_DEV_ALREADY_RUNNING');
      expect(refused?.fix).toContain(`fuser ${join(stateDir, PRESENCE_FILE)} `);
      expect(writtenLock(stateDir)).toBeUndefined();
      // Nor is one that a kill left behind named for it.
      await Bun.write(
        lockPath(stateDir),
        JSON.stringify({ ...lockedHost(), pid: 2 ** 22 + 7, port: 1 }),
      );
      expect((await refusal(boot(stateDir)))?.cause).toContain('does not say which');
    } finally {
      pause.mockRestore();
    }
  });
});

describe('unit · whose a pid in a lock is', () => {
  test('a lock says this boot and PID namespace, whatever the host is called', () => {
    expect(pidsAreHere({ ...lockedHost(), host: 'renamed' })).toBe(true);
    // Two machines: one name, and the number every kernel gives its first namespace.
    expect(pidsAreHere({ ...lockedHost(), machine: machineId().replace(/^./, 'z') })).toBe(false);
    expect(pidsAreHere(ELSEWHERE)).toBe(false);
    if (process.platform !== 'linux') return;
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const namespace = readlinkSync('/proc/self/ns/pid').replace(/\D/g, '');
    expect(machineId()).toBe(`${boot}/${namespace}`);
  });

  // Windows says no boot, and a computer's name may have any letter: read back as no machine at all,
  // its lock was taken for one of 33.4 and every `x stop` was refused.
  test('a machine known by its name alone is a word a lock keeps, whatever the name', () => {
    const machine = machineIn('/nowhere', 'JÖRG-PC');
    expect(readLockedHost({ machine }).machine).toBe(machine);
    expect(machineIn('/nowhere', 'JÖRG-PC')).toBe(machine);
    if (process.platform !== 'darwin') expect(machineIn('/nowhere', 'JURG-PC')).not.toBe(machine);
  });

  test('it is the same word in every process of this machine', async () => {
    const child = Bun.spawn([
      process.execPath,
      '--print',
      `(await import(${JSON.stringify(join(import.meta.dir, 'dev-lock-presence.ts'))})).machineId()`,
    ]);
    expect((await new Response(child.stdout).text()).trim()).toBe(machineId());
  });

  // 33.4 and before: a pid and its start time, which only one process can have.
  test('a lock that does not say is judged by the start time, and never signalled without', async () => {
    const signalled: number[] = [];
    let runs = true;
    const stop = async (says: Partial<DevLock>) => {
      const { stateDir } = await theirs(process.pid, says);
      return stopDev({
        stateDir,
        timeoutMs: 1_000,
        alive: () => runs,
        kill: (pid) => {
          signalled.push(pid);
          runs = false;
        },
      });
    };
    expect(await stop({ started: '1' })).toEqual({ stopped: false, stale: true });
    const unsure = await refusal(stop({}));
    expect(unsure).toBeUltimateError('X_DEV_STOP_DENIED');
    expect(unsure?.fix).toStartWith('curl -sI http://localhost:3000 ');
    expect(signalled).toEqual([]);
    expect(await stop(await startedOf(process.pid))).toMatchObject({ stopped: true });
    expect(signalled).toEqual([process.pid]);
  });

  // A container of 33.4: its pid is nobody's here, or a stranger's, and neither says it is gone.
  test.each(PIDS.slice(0, 2))(
    'an older lock is live while its database is open: %s',
    async (_name, pid) => {
      const { stateDir, lock } = await theirs(pid, { started: '1' });
      const stop = () =>
        stopDev({ stateDir, timeoutMs: 1_000, kill: () => expect.unreachable('sent') });
      {
        using _there = await heldByAnother(stateDir, 'pgdata.lock');
        expect(await refusal(stop())).toBeUltimateError('X_DEV_STOP_DENIED');
        // Nor is it this one's supervisor for having its number.
        for (const supervisor of [undefined, pid]) {
          expect(await refusal(boot(stateDir, { supervisor }))).toBeUltimateError(
            'X_DEV_ALREADY_RUNNING',
          );
        }
        expect(writtenLock(stateDir)).toEqual(lock);
      }
      expect((await boot(stateDir)).clearedStale).toBe(true);
      clearLock(stateDir);
    },
  );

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
    const docker = line(`/var/lib/docker/containers/${id}/hostname`, '/etc/hostname');
    const podman = line(`/overlay-containers/${id}/userdata/hostname`, '/etc/hostname');
    expect(containerOf(`700 1 0:52 / / rw - overlay\n${docker}\n`)).toBe('7d9cf31c0f84');
    expect(containerOf(podman)).toBe('7d9cf31c0f84');
    expect(containerOf(line('/', `/var/lib/docker/containers/${id}/mounts/shm`))).toBeUndefined();
    expect(containerOf('')).toBeUndefined();
  });

  test('what a lock says of its host is read only as it is spelled: it is printed in a command', () => {
    const own = lockedHost();
    expect(readLockedHost({ ...own })).toEqual(own);
    expect(readLockedHost({ host: 'a; rm -rf ~', machine: '1; id', container: '$(id)' })).toEqual(
      {},
    );
    expect(readLockedHost({ host: 7 })).toEqual({});
  });
});

const binding = await flockBinding();
const locks = (fd: number): boolean => binding.ok && binding.tryLock(fd);
