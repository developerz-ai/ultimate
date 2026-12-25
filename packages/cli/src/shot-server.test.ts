// The scratch server `x shot` boots gives the embedded database's directory back in one order: the
// server that holds it stopped, then the lock that claims it cleared, whatever the stop did.

import { afterAll, expect, test } from 'bun:test';
// why: Bun has no synchronous existence check of its own.
import { existsSync } from 'node:fs';
import { tempTrees } from '@ultimat3/testing';
import { DevAlreadyRunningError, type DevLock, lockPath, writeLock } from './dev-lock';
import { writtenLock } from './dev-lock-file';
import { resolveServices } from './runtime-bindings';
import { devServerFor } from './shot-server';

const trees = tempTrees();
afterAll(() => trees.dispose());

const PORT = 0;

test.each([
  ['stops', undefined],
  ['fails to stop', new TypeError('close refused')],
])('the lock outlives a server that %s, and is gone after it', async (_what, failure) => {
  const root = trees.make('shot-server-');
  const lock = lockPath(resolveServices(root, {}).stateDir);
  const held: boolean[] = [];
  const server = await devServerFor(root, {}, PORT, async () => ({
    url: 'http://127.0.0.1:1',
    stop: async () => {
      held.push(existsSync(lock));
      if (failure !== undefined) throw failure;
    },
  }));
  expect(existsSync(lock)).toBe(true);
  const stopped = await server.stop().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(stopped).toBe(failure);
  expect(held).toEqual([true]);
  expect(existsSync(lock)).toBe(false);
});

// `ui.shot` asks for port 0. The lock said 0 too, so a `db.query` beside it dialled port 0 until the
// claim was two minutes old, and was then refused.
test('the lock names the port the server bound, not the one it asked for', async () => {
  const root = trees.make('shot-server-');
  const { stateDir } = resolveServices(root, {});
  const server = await devServerFor(root, {}, PORT, async () => ({
    url: 'http://localhost:15837',
    stop: async () => undefined,
  }));
  expect(writtenLock(stateDir)).toMatchObject({ port: 15837, url: 'http://localhost:15837' });
  await server.stop();
});

// Its fix is `x stop`, which ends an agent's session: the refusal says so before it is pasted.
test('a refusal names a holder that is no x dev, and what stopping it ends', async () => {
  const stateDir = trees.make('shot-server-');
  const lock: DevLock = { pid: 7, port: 1, url: 'http://localhost:1', startedAt: '' };
  await writeLock(stateDir, { ...lock, command: 'x mcp serve' });
  const read = writtenLock(stateDir) ?? expect.unreachable('no lock');
  const { cause, fix } = new DevAlreadyRunningError({ lock: read, stateDir });
  expect(cause).toStartWith('pid 7 is x mcp serve, with a server of its own on http://localhost:1');
  expect(fix).toStartWith('x stop --json   # ends that x mcp serve; ');
  const dev = new DevAlreadyRunningError({ lock: { ...lock, command: 'x dev' }, stateDir });
  expect(dev.cause).toStartWith('pid 7 is already running x dev on http://localhost:1');
  // A lock is a file anybody may edit, and this is printed.
  await writeLock(stateDir, { ...lock, command: 'x; rm -rf /' });
  expect(writtenLock(stateDir)?.command).toBeUndefined();
});
