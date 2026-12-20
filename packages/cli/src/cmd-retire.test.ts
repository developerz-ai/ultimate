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
  test('--wait returns once the process has retired and exited, inside the bound', async () => {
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

  test('a process that never exits fails the bound with X_RETIRE_TIMEOUT', async () => {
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

  test('the re-send reaches a process that armed its retire after the first signal', async () => {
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

  test('without --wait it signals once and returns at once', async () => {
    const child = await spawnChild(IGNORES);
    const result = await retireProcess({ pid: child.pid, wait: false, timeoutMs: 60_000 });
    expect(result).toMatchObject({ signalled: true, retired: false, sent: 1 });
  });

  test('a pid already gone is nothing to retire, not a failure', async () => {
    const child = await spawnChild('');
    child.kill('SIGKILL');
    await child.exited;
    const result = await retireProcess({ pid: child.pid, wait: true, timeoutMs: 1_000 });
    expect(result).toMatchObject({ signalled: false, retired: true, sent: 0 });
  });

  test('EPERM is X_RETIRE_SIGNAL_REFUSED, and so is Windows', async () => {
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const refused = await retireProcess({
      pid: 4242,
      wait: true,
      timeoutMs: 1_000,
      kill: () => {
        throw eperm;
      },
    }).catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(RetireSignalRefusedError);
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
