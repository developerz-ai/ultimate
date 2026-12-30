// The first second of an `x dev`: its supervisor has the lock before the child that serves has
// loaded, so `x stop` finds it, a second `x dev` is refused, and a stop met there starts no child.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { stopDev } from './cmd-stop';
import { claimAhead } from './dev-lock-ahead';
import { lockPath, writtenLock } from './dev-lock-file';
import { startedOf } from './dev-lock-identity';
import type { DevChild } from './dev-supervisor';
import { superviseDev } from './dev-supervisor';

const trees = tempTrees();
afterAll(() => trees.dispose());

/** An app root: `requireAppRoot` asks for the config file alone. */
const app = async (): Promise<string> => {
  const root = trees.make('dev-ahead-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'ahead' };\n");
  return root;
};

const ahead = (cwd: string, argv: readonly string[] = ['dev', '--port', '4123']) =>
  claimAhead({ argv, env: {}, cwd });

describe('unit · the dev lock before the first child', () => {
  test('is the supervisor`s own: its pid, its start and the address asked for', async () => {
    const root = await app();
    expect(await ahead(root)).toEqual({ stateDir: join(root, '.x'), clearedStale: false });
    expect(writtenLock(join(root, '.x'))).toMatchObject({
      pid: process.pid,
      port: 4123,
      url: 'http://localhost:4123',
      ...(await startedOf(process.pid)),
    });
  });

  test('a live x dev keeps its lock: the child is the one that says so', async () => {
    const root = await app();
    const stateDir = join(root, '.x');
    const other = { pid: process.ppid, port: 4000, url: 'http://localhost:4000', startedAt: '' };
    await Bun.write(lockPath(stateDir), JSON.stringify(other));
    expect(await ahead(root)).toBeUndefined();
    expect(writtenLock(stateDir)?.pid).toBe(process.ppid);
  });

  test('one a hard kill left is cleared, and that is told', async () => {
    const root = await app();
    const gone = Bun.spawn([process.execPath, '-e', '0'], { stdout: 'ignore', stderr: 'ignore' });
    await gone.exited;
    const dead = { pid: gone.pid, port: 4000, url: 'http://localhost:4000', startedAt: '' };
    await Bun.write(lockPath(join(root, '.x')), JSON.stringify(dead));
    expect(await ahead(root)).toMatchObject({ clearedStale: true });
    expect(writtenLock(join(root, '.x'))?.pid).toBe(process.pid);
  });

  test('outside an app there is nothing to claim: the child refuses it by name', async () => {
    expect(await ahead(trees.make('dev-no-app-'))).toBeUndefined();
  });
});

describe('unit · superviseDev claims before it starts a child', () => {
  test('`x stop` finds it, and the lock is gone with the supervisor', async () => {
    const root = await app();
    const stateDir = join(root, '.x');
    const seen: unknown[] = [];
    const spawn = (): DevChild => {
      seen.push(writtenLock(stateDir)?.pid);
      return { exited: Promise.resolve(0), kill: () => undefined };
    };
    const argv = ['dev', '--port', '4123'];
    const claim = (at: readonly string[]) => ahead(root, at);
    expect(await superviseDev({ bin: '/b', argv, env: {}, spawn, claim })).toBe(0);
    expect(seen).toEqual([process.pid]);
    expect(writtenLock(stateDir)).toBeUndefined();
  });

  test('a stop that lands while it claims starts no child', async () => {
    let spawned = 0;
    const spawn = (): DevChild => {
      spawned += 1;
      return { exited: Promise.resolve(0), kill: () => undefined };
    };
    const claim = async (): Promise<undefined> => {
      process.emit('SIGTERM', 'SIGTERM');
    };
    expect(await superviseDev({ bin: '/b', argv: ['dev'], env: {}, spawn, claim })).toBe(0);
    expect(spawned).toBe(0);
  });

  test.each([
    ['a child still loading is a clean end, not the signal`s 143', false, 0],
    ['a child that heard it answers for itself', true, 143],
  ])('a stop: %s', async (_name, listening, expected) => {
    const spawn = (): DevChild => {
      const ended = Promise.withResolvers<number>();
      queueMicrotask(() => process.emit('SIGTERM', 'SIGTERM'));
      return {
        exited: ended.promise,
        kill: () => ended.resolve(143),
        listening: () => listening,
      };
    };
    expect(await superviseDev({ bin: '/b', argv: ['dev'], env: {}, spawn })).toBe(expected);
  });

  test('the port of `--port 0` is in the claim as the child gets it', async () => {
    const root = await app();
    const claimed: unknown[] = [];
    const spawn = (): DevChild => ({ exited: Promise.resolve(0), kill: () => undefined });
    const claim = async (at: readonly string[]) => {
      claimed.push(at);
      return ahead(root, at);
    };
    const argv = ['dev', '--port', '0'];
    await superviseDev({ bin: '/b', argv, env: {}, spawn, claim, pickPort: () => 4500 });
    expect(claimed).toEqual([['dev', '--port', '4500']]);
  });
});

describe('unit · x stop in the first moment of an x dev', () => {
  test('signals the supervisor that has claimed and started nothing yet', async () => {
    const root = await app();
    await ahead(root);
    const signalled: number[] = [];
    let alive = true;
    const result = await stopDev({
      stateDir: join(root, '.x'),
      timeoutMs: 1_000,
      kill: (pid) => {
        signalled.push(pid);
        alive = false;
      },
      alive: () => alive,
    });
    expect(signalled).toEqual([process.pid]);
    expect(result).toMatchObject({ stopped: true, pid: process.pid, port: 4123 });
  });
});
