// The supervisor's operations over REAL child processes: a spawn reports its exit, an end is
// SIGTERM then SIGKILL within its graces, `killAll` reaps every app, and a malformed spawn is ignored.

import { afterAll, describe, expect, test } from 'bun:test';
// why: a throwaway directory for the readiness marker; Bun has no temp-dir or recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: as above.
import { join } from 'node:path'; // why: as above.
import { DRAIN_DEADLINE_DEFAULT_MS, READINESS_GRACE_DEFAULT_MS } from '@ultimat3/core';
import { SUPERVISOR_REPLY_MS, startAppSupervisor } from './e2e-app-process';
import { createSupervisor } from './e2e-app-supervisor';
import { E2E_APP_STOP_MS, spawnE2eApp } from './e2e-spawn';

const scratch = mkdtempSync(join(tmpdir(), 'x-e2e-supervisor-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Resolves once `path` exists: what a child writes when it is ready to be signalled. */
async function untilWritten(path: string): Promise<void> {
  for (let look = 0; look < 400; look += 1) {
    if (await Bun.file(path).exists()) return;
    // real-clock: a real child process starts on the OS's clock, not the frozen one.
    await Bun.sleep(25);
  }
  expect.unreachable(`${path} was never written`);
}

const BUN = process.execPath;
const recorder = (): {
  readonly sent: Record<string, unknown>[];
  readonly send: (message: Record<string, unknown>) => void;
} => {
  const sent: Record<string, unknown>[] = [];
  return { sent, send: (message) => sent.push(message) };
};

async function untilSent(
  sent: readonly Record<string, unknown>[],
  op: string,
  id: number,
): Promise<Record<string, unknown>> {
  for (let look = 0; look < 400; look += 1) {
    const found = sent.find((message) => message['op'] === op && message['id'] === id);
    if (found !== undefined) return found;
    // real-clock: a real child process exits on the OS's clock, not the frozen one.
    await Bun.sleep(25);
  }
  return expect.unreachable(`no ${op} for app ${id} within 10 s`);
}

// A value the child needs rides its environment, never the script text: code stays a literal.
const spawnMessage = (
  id: number,
  script: string,
  env: Readonly<Record<string, string>> = {},
): Record<string, unknown> => ({
  op: 'spawn',
  id,
  command: [BUN, '-e', script],
  cwd: import.meta.dir,
  env: { PATH: process.env['PATH'] ?? '', ...env },
});

describe('e2e app supervisor', () => {
  test('a spawned app that exits on its own is reported with its code', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(spawnMessage(1, 'process.exit(3)'));
    expect(await untilSent(sent, 'exited', 1)).toEqual({ op: 'exited', id: 1, code: 3 });
  });

  test('end stops an app that honours SIGTERM, within the term grace', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    const armed = join(scratch, 'term-armed');
    await supervisor.handle(
      spawnMessage(
        2,
        "process.on('SIGTERM', () => process.exit(7)); await Bun.write(process.env.ARMED, '1'); setInterval(() => {}, 1 << 30);",
        { ARMED: armed },
      ),
    );
    // Signalled once its handler is in, and judged by the code THAT handler chose: an end that
    // skipped the grace and SIGKILLed at once reads 137, which "any nonzero" let through.
    await untilWritten(armed);
    await supervisor.handle({ op: 'end', id: 2, termGraceMs: 5_000, killGraceMs: 5_000 });
    expect(sent).toContainEqual({ op: 'ended', id: 2 });
    expect(await untilSent(sent, 'exited', 2)).toEqual({ op: 'exited', id: 2, code: 7 });
  });

  // Review #1796: the exit report rides IPC, the output a pipe; the marker goes down the pipes FIRST.
  test('an exit is marked in the output before it is reported', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send, (id) => sent.push({ op: 'mark', id }));
    await supervisor.handle(spawnMessage(14, 'process.exit(5)'));
    await untilSent(sent, 'exited', 14);
    await supervisor.handle({ ...spawnMessage(15, '1'), cwd: join(scratch, 'no-such-root') });
    await untilSent(sent, 'exited', 15);
    expect(sent.map((message) => `${String(message['op'])} ${String(message['id'])}`)).toEqual([
      'mark 14',
      'exited 14',
      'mark 15',
      'exited 15',
    ]);
  });

  // Review #1796: each wait raced a `Bun.sleep` it never cancelled, so every end left its whole
  // grace pending — a process with nothing else to do stayed alive until the last one fired.
  test('an end leaves no timer behind: a process that only ended an app exits at once', async () => {
    const script = `
      const { createSupervisor } = await import(process.env.SUPERVISOR);
      const { startAppSupervisor } = await import(process.env.PARENT);
      const supervisor = createSupervisor(() => undefined);
      await supervisor.handle({ op: 'spawn', id: 1, command: [process.execPath, '-e', 'setInterval(() => {}, 1 << 30)'], cwd: process.cwd(), env: { PATH: process.env.PATH } });
      await supervisor.handle({ op: 'end', id: 1, termGraceMs: 30000, killGraceMs: 30000 });
      const parent = startAppSupervisor();
      const app = parent.spawn([process.execPath, '-e', 'setInterval(() => {}, 1 << 30)'], process.cwd(), { PATH: process.env.PATH });
      await Bun.sleep(200);
      await app.end(30000, 30000);
      await parent.close();
    `;
    const began = performance.now();
    const child = Bun.spawn([BUN, '-e', script], {
      cwd: import.meta.dir,
      env: {
        PATH: process.env['PATH'] ?? '',
        SUPERVISOR: join(import.meta.dir, 'e2e-app-supervisor.ts'),
        PARENT: join(import.meta.dir, 'e2e-app-process.ts'),
      },
      stdout: 'ignore',
      stderr: 'inherit',
    });
    expect(await child.exited).toBe(0);
    // real-clock: the child is another process, on the OS's clock.
    expect(performance.now() - began).toBeLessThan(15_000);
  }, 120_000);

  test('end SIGKILLs an app that ignores SIGTERM, once the term grace is spent', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    const armed = join(scratch, 'armed');
    await supervisor.handle(
      spawnMessage(
        3,
        "process.on('SIGTERM', () => {}); await Bun.write(process.env.ARMED, '1'); setInterval(() => {}, 1 << 30);",
        { ARMED: armed },
      ),
    );
    // Signalled only once the child SAYS its handler is in: a SIGTERM before it would kill it, and
    // the test would pass without the SIGKILL it is about.
    await untilWritten(armed);
    await supervisor.handle({ op: 'end', id: 3, termGraceMs: 200, killGraceMs: 5_000 });
    expect(sent).toContainEqual({ op: 'ended', id: 3 });
    // 128 + 9: it took the SIGKILL. A SIGTERM death would read 143.
    expect(await untilSent(sent, 'exited', 3)).toEqual({ op: 'exited', id: 3, code: 137 });
  });

  test('ending an app it never spawned still answers, so the caller never waits', async () => {
    const { sent, send } = recorder();
    await createSupervisor(send).handle({ op: 'end', id: 9, termGraceMs: 10, killGraceMs: 10 });
    expect(sent).toEqual([{ op: 'ended', id: 9 }]);
  });

  test('killAll reaps every running app at once', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(spawnMessage(4, 'setInterval(() => {}, 1 << 30);'));
    await supervisor.handle(spawnMessage(5, 'setInterval(() => {}, 1 << 30);'));
    supervisor.killAll();
    await untilSent(sent, 'exited', 4);
    await untilSent(sent, 'exited', 5);
  });

  test('a spawn whose command is not a list of strings, and an unknown op, do nothing', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle({ op: 'spawn', id: 6, command: 'bun -e 1', cwd: '.', env: {} });
    await supervisor.handle({ op: 'restart', id: 6 });
    await supervisor.handle('spawn');
    expect(sent).toEqual([]);
  });
});

describe('e2e app supervisor · review #1793', () => {
  test('an app that exits on its own is forgotten: repeated failed boots hold no dead handles', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle(spawnMessage(10, 'process.exit(1)'));
    await supervisor.handle(spawnMessage(11, 'process.exit(1)'));
    await untilSent(sent, 'exited', 10);
    await untilSent(sent, 'exited', 11);
    expect(supervisor.running()).toBe(0);
  });

  test('a spawn the OS refuses is reported at once, with its reason, and the supervisor lives on', async () => {
    const { sent, send } = recorder();
    const supervisor = createSupervisor(send);
    await supervisor.handle({ ...spawnMessage(12, '1'), cwd: join(scratch, 'no-such-root') });
    const refused = await untilSent(sent, 'exited', 12);
    expect(refused['code']).toBe(-1);
    expect(String(refused['error'])).toContain('ENOENT');
    await supervisor.handle(spawnMessage(13, 'process.exit(4)'));
    expect((await untilSent(sent, 'exited', 13))['code']).toBe(4);
  });

  test('the parent hears a refused spawn as the app’s own failure, never a silent exit', async () => {
    const supervisor = startAppSupervisor();
    try {
      const app = supervisor.spawn([BUN, '-e', '1'], join(scratch, 'no-such-root'), {});
      // real-clock: the OS refuses a real child's spawn on its own clock, not the frozen one.
      for (let look = 0; look < 400 && app.exitCode === null; look += 1) await Bun.sleep(25);
      expect(app.exitCode).toBe(-1);
      expect(app.failure()).toContain('ENOENT');
    } finally {
      await supervisor.close();
    }
  });

  test('spawnE2eApp over a root that does not exist names the OS refusal, at once', async () => {
    const began = performance.now();
    const error = await spawnE2eApp({
      root: join(scratch, 'no-such-app'),
      mode: 'serve',
      env: {},
      readyTimeoutMs: 20_000,
    }).catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_E2E_APP_FAILED');
    expect((error as { cause: string }).cause).toContain('ENOENT');
    expect(performance.now() - began).toBeLessThan(10_000);
  }, 30_000);

  test('the stop budget covers the drain, the kill, and both supervisor replies', () => {
    expect(E2E_APP_STOP_MS).toBe(
      READINESS_GRACE_DEFAULT_MS + DRAIN_DEADLINE_DEFAULT_MS + 5_000 + 2 * SUPERVISOR_REPLY_MS,
    );
  });
});
