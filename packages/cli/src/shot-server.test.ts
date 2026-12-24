// The scratch server `x shot` boots gives the embedded database's directory back in one order: the
// server that holds it stopped, then the lock that claims it cleared, whatever the stop did.

import { afterAll, expect, test } from 'bun:test';
// why: Bun has no synchronous existence check of its own.
import { existsSync } from 'node:fs';
import { tempTrees } from '@ultimat3/testing';
import { lockPath } from './dev-lock';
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
