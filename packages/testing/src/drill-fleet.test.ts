// `exitWithin`, against a scripted role: an exit inside the window is its code and no signal; a role
// that will not exit is SIGKILLed and reported `null`, so a wedged drain ends the drill. And a start
// that failed keeps its own error when the stop after it fails too. And a fleet whose
// performance.now is frozen still times out waiting for a role: an end-to-end start, twice, on
// mocked services.

import { describe, expect, test } from 'bun:test';
// why: Bun has no synchronous temporary-directory and path API; these tests need a real directory
// before the fleet starts and `Bun.write` cannot create or remove one atomically at test teardown.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotImplementedError } from '@ultimat3/core';
import type { DrillRoleProcess } from './drill-fleet';
import { exitWithin, stopAfterFailedStart } from './drill-fleet';

const scripted = (exit: Promise<number>) => {
  const signals: string[] = [];
  const role: DrillRoleProcess = {
    role: 'worker',
    origin: 'http://127.0.0.1:1',
    readyz: 'http://127.0.0.1:2/readyz',
    signal: (signal) => {
      signals.push(signal);
    },
    exited: () => exit,
    respawn: async () => expect.unreachable('exitWithin never respawns'),
    log: () => '',
  };
  return { role, signals };
};

describe('exitWithin', () => {
  test('an exit inside the window is its code, and nothing is signalled', async () => {
    const { role, signals } = scripted(Promise.resolve(143));
    expect(await exitWithin(role, 1_000)).toBe(143);
    expect(signals).toEqual([]);
  });

  test('a role still running past the window is SIGKILLed and reported null', async () => {
    const exit = Promise.withResolvers<number>();
    const { role, signals } = scripted(exit.promise);
    role.signal = (signal) => {
      signals.push(signal);
      if (signal === 'SIGKILL') exit.resolve(137);
    };
    expect(await exitWithin(role, 5)).toBeNull();
    expect(signals).toEqual(['SIGKILL']);
  });
});

describe('stopAfterFailedStart', () => {
  const coded = (what: string) =>
    new NotImplementedError({ cause: `${what} in this test`, fix: 'x drill --list --json' });

  test('the fleet is stopped and the start error is what is thrown', async () => {
    const stopped: string[] = [];
    const error = await stopAfterFailedStart(coded('the start'), async () => {
      stopped.push('stop');
    }).catch((thrown: unknown) => thrown);
    expect(stopped).toEqual(['stop']);
    expect(String(Reflect.get(error as object, 'cause'))).toContain('the start');
  });

  test('a stop that throws too does not replace the start error', async () => {
    const error = await stopAfterFailedStart(coded('the start'), async () => {
      throw coded('the drop');
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeUltimateError('X_NOT_IMPLEMENTED');
    expect(String(Reflect.get(error as object, 'cause'))).toContain('the start');
  });
});

/**
 * A frozen `performance.now` used to make `waitReady`/`waitWatching` deadlines unreachable:
 * `until = frozen + timeout` never arrived, so a role that never answered wedged the drill instead
 * of refusing it. The child freezes `performance.now` BEFORE loading the fleet and mocks every
 * service, then starts the fleet twice; each start must refuse on its real elapsed-time deadline,
 * and both must take about the same time. Nothing here depends on the repo's determinism preload.
 */
describe('startDrillFleet under a frozen clock', () => {
  const SRC = import.meta.dir;
  const deadlineMs = 40;

  const CHILD = `
    import { mock } from 'bun:test';

    const SRC = ${JSON.stringify(SRC)};
    const mod = (name: string) => \`\${SRC}/\${name}.ts\`;

    // Freeze the clock the fleet's readiness wait used to read, and verify the freeze itself.
    const realNow = performance.now.bind(performance);
    (performance as unknown as { now: () => number }).now = () => 1234;
    if (performance.now() !== 1234 || performance.now() !== 1234) throw new Error('clock not frozen');

    mock.module(mod('drill-scratch-db'), () => ({
      scratchDatabase: async () => ({ url: 'postgres://scratch', drop: async () => {} }),
    }));
    mock.module(mod('fault-proxy'), () => ({
      faultProxy: async () => ({ port: 1, close: () => {} }),
      faultTarget: () => ({ hostname: 'localhost', port: 5432 }),
      throughFaultProxy: (url: string) => url,
    }));
    mock.module(mod('free-port-bind'), () => ({
      bindFreePorts: async (bind: (ports: number[]) => unknown) => bind([1, 2]),
      isPortClash: () => false,
    }));
    mock.module(mod('test-seal-key'), () => ({ testSealKeyEnv: () => ({}) }));
    mock.module(mod('drill-probe'), () => ({ probeStatus: async () => null }));

    const { startDrillFleet } = await import(mod('drill-fleet'));
    const nativeSpawn = Bun.spawn;
    Bun.spawn = ((_cmd: string[], opts: { env?: Record<string, string> }) => {
      const blank = () => new ReadableStream({ start(c) { c.close(); } });
      const role = opts?.env?.ROLE ?? '';
      if (role === 'migrate') {
        return { exited: Promise.resolve(0), stdout: blank(), stderr: blank(), kill() {}, exitCode: 0 };
      }
      // Roles stay alive (exitCode null) until SIGKILL; then they exit so stop() can drain them.
      const gone = Promise.withResolvers<number>();
      return {
        exited: gone.promise,
        stdout: blank(),
        stderr: blank(),
        kill() { gone.resolve(137); },
        exitCode: null,
      };
    }) as typeof Bun.spawn;

    const timings: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const began = process.hrtime.bigint();
      const options = {
        root: process.cwd(),
        services: { postgres: 'postgres://admin' },
        roles: ['web' as const],
        readyTimeoutMs: ${deadlineMs},
      };
      let refused = '';
      try {
        const fleet = await startDrillFleet(options);
        await fleet.stop();
      } catch (error) {
        refused = String(error);
      }
      if (!refused.includes('ROLE=web never answered')) {
        throw new Error(\`run \${i}: expected a readiness refusal, got \${refused || 'a started fleet'}\`);
      }
      timings.push(Number((process.hrtime.bigint() - began) / 1_000_000n));
    }
    Bun.spawn = nativeSpawn;
    (performance as unknown as { now: () => number }).now = realNow;
    console.log('TIMINGS ' + timings.join(','));
  `;

  test('two frozen-clock starts both refuse on real elapsed time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drill-fleet-clock-'));
    try {
      const file = join(dir, 'child.ts');
      await Bun.write(file, CHILD);
      const child = Bun.spawn(['bun', file], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const code = await child.exited;
      const output = `${stdout}\n${stderr}`;
      expect(output).toContain('TIMINGS');
      expect(code).toBe(0);
      const line = output.split('\n').find((l) => l.startsWith('TIMINGS '));
      const timings = (line ?? '').slice('TIMINGS '.length).split(',').map(Number);
      expect(timings).toHaveLength(2);
      // The frozen clock cannot end the wait: without a real clock each run hangs forever.
      // Each refusal must land near the deadline, and both runs must behave the same way.
      for (const ms of timings) {
        expect(ms).toBeGreaterThanOrEqual(deadlineMs);
        expect(ms).toBeLessThan(2_000);
      }
      const [first = 0, second = 0] = timings;
      expect(Math.abs(first - second)).toBeLessThan(500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
