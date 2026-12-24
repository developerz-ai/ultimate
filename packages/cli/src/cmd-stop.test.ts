// `x stop` against a real process: a child that holds a lock in a temp state directory, as `x dev`
// does, and drains on SIGTERM the way `holdUntilShutdown` does (lock first, then exit). Each case
// waits on the child's own events, never on the clock.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory or recursive-remove native; each case gets its own state dir.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import { DevStopDeniedError, DevStopTimeoutError, stopDev } from './cmd-stop';
import { clearStaleLock, liveDevLock, lockPath, parseLock, writeLock } from './dev-lock';
import { handOver } from './dev-lock-file';
import { startedOf } from './dev-lock-identity';
import { liveDevLockChecked, refuseBesideDev } from './dev-lock-live';

const dirs: string[] = [];
const children: Bun.Subprocess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stateDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'x-stop-'));
  dirs.push(dir);
  return dir;
};

/**
 * A child that says `ready` once its SIGTERM handler is installed. `drains` removes the lock and
 * exits, as `x dev`'s shutdown does; otherwise it ignores the signal and keeps running.
 */
const holder = async (dir: string, drains: boolean): Promise<Bun.Subprocess<'ignore', 'pipe'>> => {
  const onTerm = drains
    ? `require('node:fs').rmSync(process.argv[1], { force: true }); process.exit(0);`
    : '';
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `process.on('SIGTERM', () => { ${onTerm} }); setInterval(() => {}, 1000); console.log('ready');`,
      // The lock's path is an argument the child reads, never text spliced into its source.
      lockPath(dir),
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' },
  );
  children.push(child);
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(value)).toContain('ready');
  await writeLock(dir, {
    pid: child.pid,
    port: 4123,
    url: 'http://localhost:4123',
    startedAt: '2026-11-03T00:00:00.000Z',
  });
  return child;
};

describe('unit · x stop ends the x dev this checkout lock names', () => {
  test('SIGTERM, then the pid is gone and the lock cleared before it returns', async () => {
    const dir = stateDir();
    const child = await holder(dir, true);
    const result = await stopDev({ stateDir: dir, timeoutMs: 20_000 });
    expect(result).toMatchObject({ stopped: true, pid: child.pid, port: 4123, drained: true });
    expect(await child.exited).toBe(0);
    expect(await Bun.file(lockPath(dir)).exists()).toBe(false);
  });

  test('nothing running is a pass: stopped false, nothing signalled', async () => {
    const signalled: number[] = [];
    const result = await stopDev({
      stateDir: stateDir(),
      timeoutMs: 1_000,
      kill: (pid) => signalled.push(pid),
    });
    expect(result).toEqual({ stopped: false });
    expect(signalled).toEqual([]);
  });

  test('a lock naming a dead pid is not signalled, and is left for preflight to clear', async () => {
    const dir = stateDir();
    const gone = Bun.spawn([process.execPath, '-e', '0'], { stdout: 'ignore', stderr: 'ignore' });
    await gone.exited;
    await writeLock(dir, {
      pid: gone.pid,
      port: 4123,
      url: 'http://localhost:4123',
      startedAt: '',
    });
    const signalled: number[] = [];
    const result = await stopDev({
      stateDir: dir,
      timeoutMs: 1_000,
      kill: (pid) => signalled.push(pid),
    });
    expect(result).toEqual({ stopped: false });
    expect(signalled).toEqual([]);
    expect(await Bun.file(lockPath(dir)).exists()).toBe(true);
  });

  test('a child that ignores SIGTERM is X_DEV_STOP_TIMEOUT naming its pid, and keeps its lock', async () => {
    const dir = stateDir();
    const child = await holder(dir, false);
    // The deadline must be reached on the unfreezable monotonic clock, not the deterministic one.
    // Pin `performance.now` by hand so the case proves that even a fully frozen timestamp clock
    // cannot hold stopDev past its SIGTERM deadline.
    const frozenAt = Date.now();
    const previousNow = performance.now;
    const realNow = (): number => Number(Bun.nanoseconds()) / 1e6;
    expect(frozenAt).not.toBe(realNow());
    performance.now = () => frozenAt;
    expect(performance.now()).toBe(frozenAt);
    // real-clock: another process, the child, decides when SIGTERM ends it, and we bound how long
    // stopDev may spend waiting on one that ignores the signal.
    const began = realNow();
    let refused: unknown;
    let nowAtReturn: number;
    try {
      refused = await stopDev({ stateDir: dir, timeoutMs: 300 }).catch((error: unknown) => error);
      nowAtReturn = performance.now();
    } finally {
      performance.now = previousNow;
    }
    const elapsed = realNow() - began;
    expect(elapsed).toBeGreaterThanOrEqual(299);
    expect(elapsed).toBeLessThan(5_000);
    // Deterministic timestamps stayed fixed across the wait: freezing them did not leak into, or
    // get unfrozen by, the deadline measurement.
    expect(nowAtReturn).toBe(frozenAt);
    expect(Date.now()).toBe(frozenAt);
    if (!(refused instanceof DevStopTimeoutError)) {
      return expect.unreachable('x stop returned while the pid it signalled was still running');
    }
    expect(refused).toBeInstanceOf(UltimateError);
    expect(refused.code).toBe('X_DEV_STOP_TIMEOUT');
    expect(refused.fix).toBe(`kill -9 ${String(child.pid)}   # then: x dev --json`);
    expect(refused.cause).toContain(String(child.pid));
    expect(child.exitCode).toBeNull();
    expect(await Bun.file(lockPath(dir)).exists()).toBe(true);
    // Teardown proof: end the child here and await its exit, so no process is left dangling.
    // A SIGKILL'd child has no exitCode; its signalCode is the verdict that it is gone.
    child.kill('SIGKILL');
    await child.exited;
    expect(child.signalCode).toBe('SIGKILL');
  });

  test('Windows terminates without a drain: drained false, and x stop clears the lock', async () => {
    const dir = stateDir();
    const child = await holder(dir, false);
    const result = await stopDev({
      stateDir: dir,
      timeoutMs: 20_000,
      platform: 'win32',
      // TerminateProcess, as `kill` is there: no handler runs, so nothing clears the lock.
      kill: (pid) => process.kill(pid, 'SIGKILL'),
    });
    expect(result).toMatchObject({ stopped: true, pid: child.pid, drained: false });
    await child.exited;
    expect(await Bun.file(lockPath(dir)).exists()).toBe(false);
  });
});

// A supervised `x dev` is two processes, and a child asked to stop on its way out for a restart was
// started again: `x stop` said stopped, or found no lock at all, and the server came back.
describe('unit · x stop ends the x dev, not the child it happens to run', () => {
  const named = (child: Bun.Subprocess) =>
    startedOf(child.pid).then((started) => ({ pid: child.pid, ...started }));
  const base = { port: 4123, url: 'http://localhost:4123', startedAt: '' };

  test('the supervisor is signalled, and both are gone before it returns', async () => {
    const dir = stateDir();
    const child = await holder(dir, true);
    const supervisor = await holder(dir, true);
    // As a real one does: told to stop, it stops its child.
    void supervisor.exited.then(() => child.kill());
    await writeLock(dir, { ...base, pid: child.pid, supervisor: await named(supervisor) });
    const signalled: number[] = [];
    const result = await stopDev({
      stateDir: dir,
      timeoutMs: 20_000,
      kill: (pid) => {
        signalled.push(pid);
        process.kill(pid, 'SIGTERM');
      },
    });
    expect(signalled).toEqual([supervisor.pid]);
    expect(result).toMatchObject({ stopped: true, pid: child.pid, drained: true });
    expect([supervisor.exitCode, child.exitCode]).toEqual([0, 0]);
    expect(await Bun.file(lockPath(dir)).exists()).toBe(false);
  });

  test('between two children the lock is the supervisor`s, and x stop ends it', async () => {
    const dir = stateDir();
    const supervisor = await holder(dir, false);
    handOver(dir, { ...base, pid: 1, supervisor: await named(supervisor) });
    const kill = (pid: number) => process.kill(pid, 'SIGKILL');
    const result = await stopDev({ stateDir: dir, timeoutMs: 20_000, kill });
    expect(result).toMatchObject({ stopped: true, pid: supervisor.pid });
    // Left behind by a holder that never drained, and cleared: the next `x dev` boots.
    expect(await Bun.file(lockPath(dir)).exists()).toBe(false);
  });

  test('a child that crashed leaves its supervisor to be found, but never a reused pid', async () => {
    const dir = stateDir();
    const supervisor = await holder(dir, false);
    const gone = Bun.spawn([process.execPath, '-e', '0'], { stdout: 'ignore', stderr: 'ignore' });
    await gone.exited;
    const lock = { ...base, pid: gone.pid };
    const signalled: number[] = [];
    const stop = () =>
      stopDev({
        stateDir: dir,
        timeoutMs: 20_000,
        kill: (pid) => {
          signalled.push(pid);
          process.kill(pid, 'SIGKILL');
        },
      });
    for (const supervised of [{ pid: supervisor.pid, started: '1' }, { pid: supervisor.pid }]) {
      await writeLock(dir, { ...lock, supervisor: supervised });
      expect(await stop()).toEqual({ stopped: false });
    }
    expect(signalled).toEqual([]);
    await writeLock(dir, { ...lock, supervisor: await named(supervisor) });
    expect(await stop()).toMatchObject({ stopped: true, pid: gone.pid });
    expect(signalled).toEqual([supervisor.pid]);
  });

  test('one that waits for a save has no database open: commands run, and x stop ends it', async () => {
    const dir = stateDir();
    const supervisor = await holder(dir, true);
    await writeLock(dir, { ...base, ...(await named(supervisor)), waiting: true });
    expect(await liveDevLockChecked(dir)).toBeUndefined();
    await refuseBesideDev(dir);
    expect(await stopDev({ stateDir: dir, timeoutMs: 20_000 })).toMatchObject({ stopped: true });
  });
});

describe('unit · x stop never signals a process the lock does not identify', () => {
  test('writeLock records the holder`s start time beside its pid', async () => {
    const dir = stateDir();
    const child = await holder(dir, true);
    const lock = parseLock(await Bun.file(lockPath(dir)).text());
    expect(lock?.pid).toBe(child.pid);
    expect(lock?.started).toBeDefined();
  });

  test('a reused pid (start time differs) is not signalled, and the lock is reported stale', async () => {
    const dir = stateDir();
    const stranger = await holder(dir, true);
    // The lock a kill -9 left behind: the same pid, a process that started at another time.
    await Bun.write(
      lockPath(dir),
      JSON.stringify({ pid: stranger.pid, port: 4123, url: 'http://localhost:4123', started: '1' }),
    );
    const signalled: number[] = [];
    const result = await stopDev({
      stateDir: dir,
      timeoutMs: 1_000,
      kill: (pid) => signalled.push(pid),
    });
    expect(result).toEqual({ stopped: false, stale: true });
    expect(signalled).toEqual([]);
    expect(stranger.exitCode).toBeNull();
  });

  // The lock a kill -9 left, on a pid the kernel handed to a stranger: `liveDevLock` reads the
  // stranger as the holder, so `x db reset|status|diagnostics|recount` refused
  // X_DEV_ALREADY_RUNNING with `fix: x stop`, and `x stop` answered "stale" and left it there.
  test('a lock whose pid was reused is cleared, and liveDevLock then answers undefined', async () => {
    const dir = stateDir();
    const stranger = await holder(dir, true);
    const reused = { pid: stranger.pid, port: 4123, url: 'http://localhost:4123', started: '1' };
    await Bun.write(lockPath(dir), JSON.stringify(reused));
    // Before any `x stop`: the commands that refuse beside a live `x dev` already see no holder.
    expect(liveDevLock(dir)?.pid).toBe(stranger.pid);
    expect(await liveDevLockChecked(dir)).toBeUndefined();
    await refuseBesideDev(dir);

    await stopDev({ stateDir: dir, timeoutMs: 1_000, kill: () => undefined });
    expect(await Bun.file(lockPath(dir)).exists()).toBe(false);
    expect(await Bun.file(`${lockPath(dir)}.steal`).exists()).toBe(false);
    expect(liveDevLock(dir)).toBeUndefined();
    expect(stranger.exitCode).toBeNull();
  });

  test('the x dev that wrote the lock is still the holder those commands refuse beside', async () => {
    const dir = stateDir();
    const child = await holder(dir, true);
    expect((await liveDevLockChecked(dir))?.pid).toBe(child.pid);
    const refusal = await refuseBesideDev(dir).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UltimateError);
    expect((refusal as UltimateError).code).toBe('X_DEV_ALREADY_RUNNING');
  });

  test('a lock that changed hands since it was judged stale is never deleted', async () => {
    const dir = stateDir();
    const child = await holder(dir, true);
    const before = await Bun.file(lockPath(dir)).text();
    // Judged from an older read of the file: same pid, another start time.
    clearStaleLock(dir, { pid: child.pid, port: 4123, url: '', startedAt: '', started: '1' });
    expect(await Bun.file(lockPath(dir)).text()).toBe(before);
  });

  test('a pid another user owns is X_DEV_STOP_DENIED, never a raw EPERM', async () => {
    const dir = stateDir();
    const child = await holder(dir, false);
    const refused = await stopDev({
      stateDir: dir,
      timeoutMs: 1_000,
      kill: () => {
        throw Object.assign(new TypeError('kill EPERM'), { code: 'EPERM' });
      },
    }).catch((error: unknown) => error);
    if (!(refused instanceof DevStopDeniedError)) {
      return expect.unreachable('x stop let the EPERM escape uncoded');
    }
    expect(refused.code).toBe('X_DEV_STOP_DENIED');
    expect(refused.cause).toContain(String(child.pid));
    expect(refused.fix).toBe(
      `ps -o user= -p ${String(child.pid)}   # then, as that user: x stop --json`,
    );
  });
});
