// A container's web or sync port another process has. Bun's bare `Is port 3000 in use?` was all a
// supervised child said of it, and the sync role's refusal told a pod to run `x dev`. In `x dev`
// the refusal is `dev-boot.ts`'s, which names who has the port.

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
import { resetLifecycle, UltimateError } from '@ultimat3/core';
import { bindFreePorts, isPortClash } from '@ultimat3/testing';
import { settled } from './dev-turns-fixture';
import { startRoles } from './role-start';
import { fixtureRuntime, resetDevRolesState } from './role-start-fixture';
import * as sync from './role-sync';

const ROOT = `${import.meta.dir}/../.roles-port-taken-fixture`;

afterEach(() => {
  resetDevRolesState();
  resetLifecycle();
});

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

/** What `role` answers where another process has the port it would listen on, and that port. */
const refusal = async (role: 'web' | 'sync') => {
  const holder = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const taken = holder.port ?? expect.unreachable('the holder opened no TCP port');
  try {
    const error = await startRoles({
      roles: [role],
      port: role === 'web' ? taken : taken - 1,
      metricsPort: 0,
      buildId: 'test',
      runtime: fixtureRuntime(ROOT),
      env: {},
      routes: [],
      http: { dev: false, hostname: '127.0.0.1' },
    }).then(
      () => 'started',
      (thrown: unknown) => thrown,
    );
    return { error, taken };
  } finally {
    await holder.stop(true);
  }
};

test('a host is told of the web listener before a later role starts', async () => {
  // The web role binds the port below the one that is taken, and that has to be free.
  await bindFreePorts(
    async ([port = 0]) => {
      const holder = Bun.serve({
        hostname: '127.0.0.1',
        port: port + 1,
        fetch: () => new Response(),
      });
      const told: string[] = [];
      try {
        const error = await startRoles({
          roles: ['web', 'sync'],
          port,
          metricsPort: 0,
          buildId: 'test',
          runtime: fixtureRuntime(ROOT),
          env: {},
          routes: [],
          http: { dev: true, hostname: '127.0.0.1' },
          onListen: (url) => told.push(url),
        }).then(
          () => 'started',
          (thrown: unknown) => thrown,
        );
        // Bun's own word is the web role's: somebody else was faster, and another pair is asked for.
        if (!(error instanceof UltimateError) && isPortClash(error)) throw error;
        // The sync role never started: the web role's url did not wait for it.
        expect(error).toBeUltimateError('X_PORT_IN_USE');
        expect(told).toEqual([`http://127.0.0.1:${String(port)}`]);
      } finally {
        await holder.stop(true);
        resetDevRolesState();
        resetLifecycle();
      }
    },
    { pair: true },
  );
});

test('a host that throws when it is told is answered once the sync node has stopped', async () => {
  const prepare = sync.prepareSync;
  const [stopping, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const watched = spyOn(sync, 'prepareSync').mockImplementation(async (options) => {
    const node = await prepare(options);
    const stop = async (): Promise<void> => {
      stopping.resolve();
      await released.promise;
      await node.stop();
    };
    return { ...node, stop };
  });
  try {
    const refused = startRoles({
      roles: ['web', 'sync'],
      port: 0,
      metricsPort: 0,
      buildId: 'test',
      runtime: fixtureRuntime(ROOT),
      env: {},
      routes: [],
      http: { dev: true, hostname: '127.0.0.1' },
      onListen: () => {
        throw new UltimateError({
          code: 'X_CLI_UNEXPECTED',
          cause: 'the host is gone',
          fix: 'x dev',
        });
      },
    });
    let answered = false;
    const answer = refused.catch((error: unknown) => {
      answered = true;
      return error;
    });
    // Whichever comes first: with no cleanup registered, nothing is ever stopped.
    await Promise.race([stopping.promise, answer]);
    await settled();
    expect(answered).toBe(false);
    released.resolve();
    expect(await answer).toBeUltimateError('X_CLI_UNEXPECTED');
  } finally {
    released.resolve();
    watched.mockRestore();
  }
});

describe('a container whose port is taken', () => {
  test.each(['web', 'sync'] as const)(
    'ROLE=%s is X_PORT_IN_USE, naming the port and moving PORT, never `x dev`',
    async (role) => {
      const { error, taken } = await refusal(role);
      expect(error).toBeUltimateError('X_PORT_IN_USE');
      const { cause, fix } = error as { cause: string; fix: string };
      expect(cause).toContain(`ROLE=${role}`);
      expect(cause).toContain(String(taken));
      const moved = Number(/^PORT=(\d+) /.exec(fix)?.[1]);
      expect(fix).toStartWith(`PORT=${String(moved)} ROLE=${role} bun apps/web/server.ts`);
      // Neither the port that is taken nor, for the sync role, the PORT whose neighbour is.
      const listens = role === 'web' ? moved : moved + 1;
      expect(listens).not.toBe(taken);
      expect(`${cause}${fix}`).not.toContain('x dev');
    },
  );
});
