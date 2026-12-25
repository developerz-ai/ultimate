// The dev lock from one child of a supervised `x dev` to the next: its supervisor has it in
// between, only the supervisor's own child takes it back, and a child that could not boot returns it.

import { afterAll, describe, expect, test } from 'bun:test';
import { tempTrees } from '@ultimat3/testing';
import { type PreflightInput, preflight, writeLock } from './dev-lock';
import { handOver, writtenLock } from './dev-lock-file';
import { startedOf } from './dev-lock-identity';
import { liveDevLockChecked } from './dev-lock-live';

const trees = tempTrees();
afterAll(() => trees.dispose());

/** The supervisor a real child has is its parent; here it is this test's. */
const SUPERVISOR = process.ppid;
const BASE = { port: 4123, url: 'http://localhost:4123' };

const input = (stateDir: string): PreflightInput => ({
  stateDir,
  port: 4123,
  hostname: 'localhost',
  portBound: () => false,
});

/** The state directory of an `x dev` whose first child has gone and whose next has not claimed. */
async function between(): Promise<string> {
  const dir = trees.make('dev-handover-');
  const supervisor = { pid: SUPERVISOR, ...(await startedOf(SUPERVISOR)) };
  const first = { ...BASE, pid: process.pid, startedAt: '', supervisor };
  await writeLock(dir, first);
  handOver(dir, first);
  return dir;
}

describe('unit · the dev lock between two children of one x dev', () => {
  test('is the supervisor`s, freshly stamped: a command that asks waits for the boot', async () => {
    const lock = writtenLock(await between());
    expect(lock).toMatchObject({ ...BASE, pid: SUPERVISOR, ...(await startedOf(SUPERVISOR)) });
    expect(lock?.supervisor).toBeUndefined();
    expect(Date.now() - Date.parse(lock?.startedAt ?? '')).toBeLessThan(60_000);
  });

  test('one whose start the OS would not say has no start: the child`s read as a reused pid', async () => {
    const dir = trees.make('dev-handover-');
    const child = { ...BASE, pid: process.pid, startedAt: '', supervisor: { pid: SUPERVISOR } };
    // Another process's start than the supervisor's, whatever clock tick the two really began on.
    await writeLock(dir, { ...child, started: '1' });
    handOver(dir, { ...child, started: '1' });
    expect(writtenLock(dir)?.started).toBeUndefined();
    expect((await liveDevLockChecked(dir))?.pid).toBe(SUPERVISOR);
  });

  test('another x dev is refused then: it used to win the claim and end the first one', async () => {
    const dir = await between();
    const refused = await preflight(input(dir)).catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_DEV_ALREADY_RUNNING');
    expect(writtenLock(dir)?.pid).toBe(SUPERVISOR);
  });

  test('the next child takes it over, naming its supervisor', async () => {
    const dir = await between();
    const { clearedStale, lock } = await preflight({ ...input(dir), supervisor: SUPERVISOR });
    expect(clearedStale).toBe(false);
    expect(lock).toMatchObject({ pid: process.pid, supervisor: { pid: SUPERVISOR } });
    expect(writtenLock(dir)).toEqual(lock);
  });

  test('one that could not boot returns it, waiting for the save that repairs it', async () => {
    const dir = await between();
    const { release } = await preflight({ ...input(dir), supervisor: SUPERVISOR });
    release();
    expect(writtenLock(dir)).toMatchObject({ pid: SUPERVISOR, waiting: true });
    // And that save's child has it again, waiting no more.
    await preflight({ ...input(dir), supervisor: SUPERVISOR });
    expect(writtenLock(dir)).toMatchObject({ pid: process.pid });
    expect(writtenLock(dir)?.waiting).toBeUndefined();
  });

  test('a child whose picked port is taken leaves it to the supervisor that picks again', async () => {
    const taken: PreflightInput = {
      ...input(trees.make('dev-handover-')),
      supervisor: SUPERVISOR,
      portBound: () => true,
      holder: async () => ({}),
    };
    const refused = await preflight({ ...taken, picked: true }).catch((error: unknown) => error);
    expect(refused).toBeUltimateError('X_PORT_IN_USE');
    expect(writtenLock(taken.stateDir)).toMatchObject({ pid: SUPERVISOR, port: 4123 });
    // A typed one ends `x dev`: nobody is left to hold it.
    const typed = { ...taken, stateDir: trees.make('dev-handover-') };
    expect(await preflight(typed).catch((error: unknown) => error)).toBeUltimateError(
      'X_PORT_IN_USE',
    );
    expect(writtenLock(typed.stateDir)).toBeUndefined();
  });

  test('a first child, and one told to stop, leave no lock behind', async () => {
    const first = trees.make('dev-handover-');
    (await preflight({ ...input(first), supervisor: SUPERVISOR })).release();
    expect(writtenLock(first)).toBeUndefined();

    const stopped = await between();
    const { release } = await preflight({ ...input(stopped), supervisor: SUPERVISOR });
    release('nobody');
    expect(writtenLock(stopped)).toBeUndefined();
  });
});
