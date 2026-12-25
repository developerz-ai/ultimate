// `x retire` against real processes: a child that retires on SIGUSR2 is waited out, one that never
// exits fails the bound with `X_RETIRE_TIMEOUT`, one that arms its listener late is reached by the
// re-send, and a pid already gone is no failure.

import { afterEach, describe, expect, test } from 'bun:test';
import { REQUIRED_BUN } from './app-root';
import {
  RetireSignalRefusedError,
  RetireTimeoutError,
  retireCommand,
  retireProcess,
} from './cmd-retire';
import type { PinnedProcess } from './cmd-retire-pidfd';
import type { CommandContext } from './command';
import type { ExecResult } from './exec';
import { parseArgs } from './parse';

const children: Bun.Subprocess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

/** A child that prints `ready` once `script` has run, so no signal lands before its listener. */
async function spawnChild(script: string): Promise<Bun.Subprocess<'ignore', 'pipe', 'inherit'>> {
  const child = Bun.spawn(
    [process.execPath, '-e', `${script}; console.log('ready'); setInterval(() => {}, 1000);`],
    {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  children.push(child);
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(value)).toContain('ready');
  return child;
}

/** Every case that sends a real SIGUSR2: Windows has none, and `x retire` refuses it there. */
const posix = test.skipIf(process.platform === 'win32');
/**
 * A real child other than init: the armed handshake reads procfs and every signal goes through a
 * pidfd, so only Linux on the two arches the handle binds for.
 */
const procfs = test.skipIf(
  process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch),
);

/** A handle that records each signal sent through it; `gone` once `goneAfter` signals landed. */
const fakePin = (signals: number[], goneAfter = Number.POSITIVE_INFINITY) => {
  return async (): Promise<PinnedProcess> => ({
    send: (signal) => {
      if (signals.length >= goneAfter) return 'gone';
      signals.push(signal);
      return 'sent';
    },
    close: () => undefined,
  });
};

/** A numeric kill that must never run: the handle carries every signal to a pid other than 1. */
const noNumericKill = (): void => {
  expect.unreachable('a pid other than 1 is signalled through its handle, never its number');
};

const RETIRES = "process.on('SIGUSR2', () => setTimeout(() => process.exit(0), 300))";
const IGNORES = "process.on('SIGUSR2', () => {})";

const runner = async (command: readonly string[]): Promise<ExecResult> => ({
  command,
  ok: true,
  code: 0,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

const context = (argv: readonly string[]): CommandContext =>
  ({
    args: parseArgs([...argv], [retireCommand.spec]),
    cwd: process.cwd(),
    runner,
    env: {},
    bunVersion: REQUIRED_BUN,
  }) as CommandContext;

describe('unit · x retire', () => {
  procfs('--wait returns once the process has retired and exited, inside the bound', async () => {
    const child = await spawnChild(RETIRES);
    const result = await retireCommand.run(
      context(['retire', '--wait', '--pid', String(child.pid), '--timeout', '10s']),
    );
    expect(result.ok).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data['retired']).toBe(true);
    expect(data['signalled']).toBe(true);
    expect(data['waitedMs'] as number).toBeLessThan(10_000);
    // Gone BEFORE the command returned: the verdict is the exit, never a guess at it.
    expect(child.exitCode).toBe(0);
  });

  procfs('a process that never exits fails the bound with X_RETIRE_TIMEOUT', async () => {
    const child = await spawnChild(IGNORES);
    const error = await retireProcess({
      pid: child.pid,
      wait: true,
      timeoutMs: 400,
      pollMs: 50,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RetireTimeoutError);
    expect((error as RetireTimeoutError).code).toBe('X_RETIRE_TIMEOUT');
    // Still alive: the timeout is a verdict, never a kill.
    expect(child.exitCode).toBeNull();
  });

  procfs('the re-send reaches a process that armed its retire after the first signal', async () => {
    // Ignores the first SIGUSR2 (no retire armed yet, as PID 1 before its boot), retires on the next.
    const child = await spawnChild(
      `let seen = 0; process.on('SIGUSR2', () => { seen += 1; if (seen > 1) process.exit(0); })`,
    );
    const result = await retireProcess({
      pid: child.pid,
      wait: true,
      timeoutMs: 5_000,
      pollMs: 50,
      resendMs: 200,
    });
    expect(result.retired).toBe(true);
    expect(result.sent).toBeGreaterThanOrEqual(2);
  });

  procfs('without --wait it signals once and returns at once', async () => {
    const child = await spawnChild(IGNORES);
    const result = await retireProcess({ pid: child.pid, wait: false, timeoutMs: 60_000 });
    expect(result).toMatchObject({ signalled: true, retired: false, sent: 1 });
  });

  posix('a pid already gone is nothing to retire, not a failure', async () => {
    const child = await spawnChild('');
    child.kill('SIGKILL');
    await child.exited;
    const result = await retireProcess({ pid: child.pid, wait: true, timeoutMs: 1_000 });
    expect(result).toMatchObject({ signalled: false, retired: true, sent: 0 });
  });

  procfs(
    'a process that has not armed its retire is never signalled: the signal would kill it',
    async () => {
      // No SIGUSR2 listener, as a worker mid-boot: Bun's default action for it ends the process.
      const child = await spawnChild('');
      const refused = await retireProcess({ pid: child.pid, wait: false, timeoutMs: 1_000 }).catch(
        (caught: unknown) => caught,
      );
      expect(refused).toMatchObject({
        code: 'X_RETIRE_SIGNAL_REFUSED',
        fix: `x retire --wait --pid ${String(child.pid)} --json   # signals once the listener is armed`,
      });
      const waited = await retireProcess({
        pid: child.pid,
        wait: true,
        timeoutMs: 400,
        pollMs: 50,
      }).catch((caught: unknown) => caught);
      expect(waited).toMatchObject({ code: 'X_RETIRE_TIMEOUT', meta: { sent: 0 } });
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    },
  );

  procfs('--wait holds the signal until the process arms its retire, then retires it', async () => {
    const child = await spawnChild(`setTimeout(() => { ${RETIRES}; }, 300)`);
    const result = await retireProcess({
      pid: child.pid,
      wait: true,
      timeoutMs: 5_000,
      pollMs: 50,
      resendMs: 10_000,
    });
    expect(result).toMatchObject({ signalled: true, retired: true, sent: 1 });
    await child.exited;
    // Exited through its own retire, never killed by an unhandled SIGUSR2.
    expect(child.signalCode).toBeNull();
    expect(child.exitCode).toBe(0);
  });

  test('a pid recycled mid-wait is the original gone: the newcomer is never signalled', async () => {
    const signals: number[] = [];
    let reads = 0;
    const result = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 5_000,
      pollMs: 10,
      resendMs: 10,
      platform: 'linux',
      kill: noNumericKill,
      pin: fakePin(signals),
      alive: () => true,
      // The original for two reads, then another process holding the same number.
      identity: async () => {
        reads += 1;
        return { start: reads <= 2 ? '100' : '900', armed: true };
      },
    });
    expect(result).toMatchObject({ retired: true, sent: 1 });
    // The probe (0) and one retire (12), both through the handle.
    expect(signals).toEqual([0, 12]);
  });

  test('the bound is checked after the sleep: no re-send lands at the deadline', async () => {
    let sent = 0;
    const error = await retireProcess({
      pid: 1,
      wait: true,
      timeoutMs: 60,
      pollMs: 60,
      resendMs: 60,
      platform: 'linux',
      kill: () => {
        sent += 1;
      },
      alive: () => true,
      identity: async () => undefined,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'X_RETIRE_TIMEOUT', meta: { sent: 1 } });
    expect(sent).toBe(1);
  });

  test('facts unreadable while the pid is alive are unknown, never a retire', async () => {
    let reads = 0;
    const signals: number[] = [];
    const error = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 100,
      pollMs: 10,
      resendMs: 10,
      platform: 'linux',
      kill: noNumericKill,
      pin: fakePin(signals),
      alive: () => true,
      // Read once at the start, then unreadable: no exit and no replacement was observed.
      identity: async () => {
        reads += 1;
        return reads === 1 ? { start: '100', armed: true } : undefined;
      },
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'X_RETIRE_TIMEOUT', meta: { sent: 1 } });
    expect(signals).toEqual([0, 12]);
  });

  test('a pid other than init with no kernel handle is refused, never signalled by number', async () => {
    let sent = 0;
    const refused = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 1_000,
      platform: 'linux',
      kill: () => {
        sent += 1;
      },
      pin: async () => undefined,
      alive: () => true,
      identity: async () => ({ start: '100', armed: true }),
    }).catch((caught: unknown) => caught);
    expect(refused).toMatchObject({ code: 'X_RETIRE_SIGNAL_REFUSED' });
    expect(sent).toBe(0);
  });

  test('a handle whose process is gone ends the wait as retired, whoever holds the number', async () => {
    const signals: number[] = [];
    const result = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 5_000,
      pollMs: 10,
      resendMs: 10,
      platform: 'linux',
      kill: noNumericKill,
      // The probe and the first retire land; then the process behind the handle has exited.
      pin: fakePin(signals, 2),
      // A newcomer on the same number, indistinguishable by every number-based fact.
      alive: () => true,
      identity: async () => ({ start: '100', armed: true }),
    });
    expect(result).toMatchObject({ retired: true, sent: 1 });
  });

  test('a handle that opened on a process gone before its facts were read retires nothing', async () => {
    const result = await retireProcess({
      pid: 4242,
      wait: false,
      timeoutMs: 1_000,
      platform: 'linux',
      kill: noNumericKill,
      // Gone from the first signal on: the probe after the read says the facts are a newcomer's —
      // here an unarmed one, which read as the target's would be refused as still booting.
      pin: fakePin([], 0),
      alive: () => true,
      identity: async () => ({ start: '900', armed: false }),
    });
    expect(result).toMatchObject({ signalled: false, retired: true, sent: 0 });
  });

  test('with no procfs to read, a live pid other than init is refused, never signalled', async () => {
    let sent = 0;
    const kill = (): void => {
      sent += 1;
    };
    // Such a host gives no handle either. Left out, the real one was opened: on a runner where some
    // process was 4242, `gone` below met it alive and was refused (main, 2026-12-25).
    const pin = async (): Promise<undefined> => undefined;
    const refused = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 1_000,
      platform: 'darwin',
      kill,
      pin,
      alive: () => true,
      identity: async () => undefined,
    }).catch((caught: unknown) => caught);
    expect(refused).toMatchObject({
      code: 'X_RETIRE_SIGNAL_REFUSED',
      fix: 'x retire --wait --json   # inside the worker’s container, where it is PID 1: the kernel drops a signal init has no listener for, and the wait re-sends it',
    });
    expect(sent).toBe(0);
    // PID 1 drops an unhandled SIGUSR2 rather than dying of it: signalled, as before.
    let checks = 0;
    const init = await retireProcess({
      pid: 1,
      wait: true,
      timeoutMs: 1_000,
      pollMs: 10,
      platform: 'darwin',
      kill,
      alive: () => {
        checks += 1;
        return checks < 3;
      },
      identity: async () => undefined,
    });
    expect(init).toMatchObject({ signalled: true, retired: true });
    // A pid already gone is still nothing to retire, procfs or not.
    const gone = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 1_000,
      platform: 'darwin',
      kill,
      pin,
      alive: () => false,
      identity: async () => undefined,
    });
    expect(gone).toMatchObject({ signalled: false, retired: true, sent: 0 });
  });

  test('EPERM is X_RETIRE_SIGNAL_REFUSED, and so is Windows', async () => {
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const refused = await retireProcess({
      pid: 1,
      wait: true,
      timeoutMs: 1_000,
      kill: () => {
        throw eperm;
      },
      identity: async () => ({ start: '1', armed: true }),
    }).catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(RetireSignalRefusedError);
    // Through the handle: an errno other than ESRCH is the same refusal, the errno named.
    const handle = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 1_000,
      platform: 'linux',
      kill: noNumericKill,
      pin: async () => ({ send: () => ({ errno: 1 }), close: () => undefined }),
      alive: () => true,
      identity: async () => ({ start: '1', armed: true }),
    }).catch((caught: unknown) => caught);
    expect(handle).toMatchObject({ code: 'X_RETIRE_SIGNAL_REFUSED' });
    expect((handle as RetireSignalRefusedError).message).toContain('EPERM');
    const windows = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 1_000,
      platform: 'win32',
    }).catch((caught: unknown) => caught);
    expect((windows as RetireSignalRefusedError).code).toBe('X_RETIRE_SIGNAL_REFUSED');
  });

  test('a bad --pid or --timeout is X_CLI_BAD_FLAG before anything is signalled', async () => {
    for (const argv of [
      ['retire', '--pid', '0'],
      ['retire', '--pid', '1x'],
      ['retire', '--timeout', 'soon'],
    ]) {
      const error = await retireCommand.run(context(argv)).catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe('X_CLI_BAD_FLAG');
    }
  });
});
