// `cp -r` of a project copies `.x/dev.lock` along, and it names a live process: the ORIGINAL's
// `x dev`. In the copy `x db rollback` rolled the original's database back and `x stop` ended its
// server (2026-12-24). A project that moved, or is reached by another name, is not a copy.

import { afterAll, describe, expect, test } from 'bun:test';
import { cp, rename, symlink } from 'node:fs/promises'; // why: Bun copies, moves and links no directory.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { stopDev } from './cmd-stop';
import { type DevLock, lockPath, type PreflightInput, preflight, writeLock } from './dev-lock';
import { clearLock, handOver, writtenLock } from './dev-lock-file';
import { liveDevLockChecked } from './dev-lock-live';
import { devServerFor } from './shot-server';

const trees = tempTrees();
afterAll(() => trees.dispose());

const claim = (stateDir: string): PreflightInput => ({
  stateDir,
  port: 4123,
  hostname: 'localhost',
  portBound: () => false,
});

/** A project whose `x dev` is this process. */
async function running() {
  const root = trees.make('dev-lock-copied-');
  const app = join(root, 'app');
  const { lock } = await preflight(claim(join(app, '.x')));
  return { root, app, lock };
}

describe('unit · whose x dev a dev.lock names', () => {
  test('in a copy of the project nobody`s: nothing is asked, stopped or photographed there', async () => {
    const { root, app } = await running();
    const copy = join(root, 'copy');
    await cp(app, copy, { recursive: true });
    const state = join(copy, '.x');
    expect(await liveDevLockChecked(state)).toBeUndefined();

    const signalled: number[] = [];
    const stopped = await stopDev({
      stateDir: state,
      timeoutMs: 1,
      kill: (pid) => signalled.push(pid),
    });
    expect(stopped).toEqual({ stopped: false });
    expect(signalled).toEqual([]);

    const server = await devServerFor(copy, {}, 0, async () => ({
      url: 'http://localhost:4567',
      stop: async () => undefined,
    }));
    expect(server.origin).toBe('booted');
    // The copy's lock is its own by now, and the original's was never touched.
    expect(writtenLock(state)).toMatchObject({ pid: process.pid, port: 4567 });
    await server.stop();
    expect(await liveDevLockChecked(join(app, '.x'))).toMatchObject({ pid: process.pid });
  });

  test('an x dev started in the copy takes the copied lock for stale', async () => {
    const { root, app } = await running();
    const copy = join(root, 'copy');
    await cp(app, copy, { recursive: true });
    const second = await preflight(claim(join(copy, '.x')));
    expect(second.clearedStale).toBe(true);
    second.release();
    const refused = await preflight(claim(join(app, '.x'))).catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_DEV_ALREADY_RUNNING');
  });

  test('a project that moved, or is reached through a link, finds its own', async () => {
    const { root, app } = await running();
    await symlink(app, join(root, 'link'));
    expect(await liveDevLockChecked(join(root, 'link', '.x'))).toMatchObject({ pid: process.pid });
    await rename(app, join(root, 'moved'));
    expect(await liveDevLockChecked(join(root, 'moved', '.x'))).toMatchObject({ pid: process.pid });
  });

  test('a lock from before it said where it was written is read as it was', async () => {
    const stateDir = join(trees.make('dev-lock-copied-'), '.x');
    const older: DevLock = { pid: process.pid, port: 1, url: 'http://localhost:1', startedAt: '' };
    await Bun.write(lockPath(stateDir), JSON.stringify(older));
    expect(await liveDevLockChecked(stateDir)).toMatchObject(older);
  });
});

describe('unit · a dev.lock that is another process`s by now', () => {
  test('is neither removed nor handed over by the one that had it', async () => {
    const { app, lock } = await running();
    const stateDir = join(app, '.x');
    const another: DevLock = { ...lock, pid: process.ppid };
    await writeLock(stateDir, another);
    clearLock(stateDir);
    handOver(stateDir, { ...lock, supervisor: { pid: 1 } });
    expect(writtenLock(stateDir)?.pid).toBe(process.ppid);
  });
});
