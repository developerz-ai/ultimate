// The dev lock of a container over the same folder: its pid is nobody's here, and its lock is live
// for as long as the kernel says it is held, never by that pid.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { stopDev } from './cmd-stop';
import { preflight } from './dev-lock';
import { clearLock, type DevLock, lockPath, writtenLock } from './dev-lock-file';
import {
  dropPresence,
  heldElsewhere,
  holdPresence,
  readHost,
  stopThereFix,
} from './dev-lock-presence';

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

  test('the fix runs x stop where the holder is, in the folder it knows it by', () => {
    expect(stopThereFix({ host: 'c0ffee', dir: { path: '/work/app/.x' } })).toStartWith(
      'docker exec -w /work/app c0ffee bunx x stop --json',
    );
    expect(stopThereFix({ host: 'c0ffee', dir: { path: '/state' } })).toStartWith(
      'docker exec c0ffee bunx x stop --json',
    );
  });
});
