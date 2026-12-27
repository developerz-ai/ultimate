// What `heavy-files.ts` publishes is read by other processes at any moment, so this runs it on real
// files under the kernel's own lock.

import { afterEach, describe, expect, test } from 'bun:test';
// why: temp directories and a raw descriptor; Bun ships neither.
import {
  fstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { basename, join } from 'node:path';
import { HeavyLedgerUnavailableError } from './heavy-errors';
import {
  createEntry,
  isHeld,
  joinQueue,
  liveEntries,
  prepareLedger,
  publishRevised,
  tryLockPath,
} from './heavy-files';
import { flockBinding } from './heavy-flock';
import { readLedger, reserve } from './heavy-ledger';

// flock(2) does not exist on Windows, where admission is off (`heavy-flock.ts`).
const NO_FLOCK = process.platform === 'win32';
const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-files-'));
  dirs.push(dir);
  return dir;
};
const started: { release(): void }[] = [];
afterEach(() => {
  for (const hold of started.splice(0)) hold.release();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tryLock = async () => {
  const binding = await flockBinding();
  if (!binding.ok) expect.unreachable(binding.reason);
  return binding.tryLock;
};

// A shrink publishes a live hold's smaller document while `x heavy status` and admission read it:
// a reader mid-update sees the old charge or the new one, never a torn one that parses smaller
// (200 cut to 150 reads 100 with one digit down), and the locked file never changes inode.
describe.skipIf(NO_FLOCK)('publishRevised', () => {
  const admitted = async (dir: string) => {
    const hold = await reserve({
      dir,
      capacityMb: 1000,
      unitMb: 50,
      units: 4,
      label: 'shrinking',
      cwd: '/w',
      tryLock: await tryLock(),
    });
    started.push(hold);
    return { hold, name: basename(hold.path) };
  };
  const charges = async (dir: string) =>
    readLedger(dir, await tryLock()).holds.map((one) => one.mb);
  const doc = (mb: number) => JSON.stringify({ pid: 1, mb, label: 'shrinking', cwd: '/w', at: 1 });

  test('a reader mid-update sees the old charge, then the new one', async () => {
    const dir = scratch();
    const { hold, name } = await admitted(dir);
    const inode = statSync(hold.path).ino;
    const seen: number[] = [];
    const lock = await tryLock();
    publishRevised(dir, name, doc(150), (fd, text) => {
      writeSync(fd, text.slice(0, text.indexOf('150') + 1));
      seen.push(...readLedger(dir, lock).holds.map((one) => one.mb));
      writeSync(fd, text.slice(text.indexOf('150') + 1));
      seen.push(...readLedger(dir, lock).holds.map((one) => one.mb));
    });
    expect(seen).toEqual([200, 200]);
    expect(await charges(dir)).toEqual([150]);
    expect(statSync(hold.path).ino).toBe(inode);
    expect(isHeld(hold.path, lock)).toBe(true);
    hold.release();
  });

  test('a write that stops part way leaves the old charge and no temp file', async () => {
    const dir = scratch();
    const { hold, name } = await admitted(dir);
    const torn = () =>
      publishRevised(dir, name, doc(150), (fd, text) => {
        writeSync(fd, text.slice(0, text.indexOf('150') + 1));
        throw new HeavyLedgerUnavailableError('the disk filled');
      });
    expect(torn).toThrow('X_HEAVY_LEDGER_UNAVAILABLE');
    expect(await charges(dir)).toEqual([200]);
    expect(readdirSync(dir).filter((one) => one.startsWith('tmp-'))).toEqual([]);
    hold.release();
  });

  test('a released hold takes its revision with it', async () => {
    const dir = scratch();
    const { hold, name } = await admitted(dir);
    publishRevised(dir, name, doc(150));
    expect(readdirSync(join(dir, 'revised'))).toEqual([name]);
    hold.release();
    expect(readdirSync(join(dir, 'revised'))).toEqual([]);
  });

  test("a dead hold's revision is swept with it", async () => {
    const dir = scratch();
    prepareLedger(dir);
    writeFileSync(join(dir, 'holds', 'dead'), doc(200));
    publishRevised(dir, 'dead', doc(150));
    const next = await reserve({
      dir,
      capacityMb: 10,
      unitMb: 1,
      units: 1,
      label: 'next',
      cwd: '/w',
      tryLock: await tryLock(),
    });
    expect(readdirSync(join(dir, 'revised'))).toEqual([]);
    next.release();
  });

  test('a revision whose hold is gone is swept under the gate', async () => {
    const dir = scratch();
    prepareLedger(dir);
    publishRevised(dir, 'orphan', doc(150));
    const next = await reserve({
      dir,
      capacityMb: 10,
      unitMb: 1,
      units: 1,
      label: 'next',
      cwd: '/w',
      tryLock: await tryLock(),
    });
    expect(readdirSync(join(dir, 'revised'))).toEqual([]);
    next.release();
  });
});

// The kernel frees a lock with its last descriptor: one left open by a failure keeps every other
// process waiting for as long as this one lives.
describe.skipIf(NO_FLOCK)('a failure once the lock is taken', () => {
  const entry = { pid: 1, mb: 1, label: 'next', cwd: '/w', at: 1 };
  const full = () => {
    throw new HeavyLedgerUnavailableError('the disk is full');
  };
  const temps = (dir: string) => readdirSync(dir).filter((one) => one.startsWith('tmp-'));
  /** The descriptors this test handed to the lock, as they are now. */
  const watched = async () => {
    const lock = await tryLock();
    const fds: number[] = [];
    return {
      lock: (fd: number) => {
        fds.push(fd);
        return lock(fd);
      },
      open: () =>
        fds.filter((fd) => {
          try {
            return fstatSync(fd).isFile();
          } catch {
            return false;
          }
        }),
    };
  };

  test('gives a lock file back, so that the next one takes it', async () => {
    const path = join(scratch(), 'gate');
    const { lock, open } = await watched();
    expect(() => tryLockPath(path, 'first', lock, full)).toThrow('X_HEAVY_LEDGER_UNAVAILABLE');
    expect(open()).toEqual([]);
    const next = tryLockPath(path, 'next', lock);
    expect(next).toBeDefined();
    next?.release();
  });

  test('leaves neither a reservation nor its temp file', async () => {
    const dir = scratch();
    prepareLedger(dir);
    const { lock, open } = await watched();
    const create = (sub: string, write?: typeof full) => () =>
      createEntry(dir, sub, 'one', entry, lock, write);
    expect(create('holds', full)).toThrow('X_HEAVY_LEDGER_UNAVAILABLE');
    // The directory it is renamed into is not there.
    expect(create('gone')).toThrow('ENOENT');
    expect([open(), temps(dir), readdirSync(join(dir, 'holds'))]).toEqual([[], [], []]);
  });

  test('leaves no joiner in front of the line', async () => {
    const dir = scratch();
    prepareLedger(dir);
    rmSync(join(dir, 'queue'), { recursive: true });
    const { lock, open } = await watched();
    const failed = await joinQueue(dir, 'main', entry, lock).catch((error: unknown) => error);
    expect(String(failed)).toContain('ENOENT');
    expect([open(), temps(dir)]).toEqual([[], []]);
  });
});

describe.skipIf(NO_FLOCK)('a hold whose owner is gone', () => {
  // Whoever reads the ledger asks the lock of each file, and one that is paused there keeps it.
  test.each([
    ['looks at it', false],
    ['clears it away', true],
  ])('counts for nobody while another one %s', async (_what, sweep) => {
    const dir = scratch();
    prepareLedger(dir);
    const holds = join(dir, 'holds');
    const doc = { pid: 1, mb: 10, label: 'dead', cwd: '/w', at: 1 };
    writeFileSync(join(holds, 'dead'), JSON.stringify(doc));
    const lock = await tryLock();
    const meanwhile: unknown[] = [];
    const paused: typeof lock = (fd, shared) => {
      const got = lock(fd, shared);
      meanwhile.push(...liveEntries(holds, lock, false), isHeld(join(holds, 'dead'), lock));
      return got;
    };
    expect(liveEntries(holds, paused, sweep)).toEqual([]);
    expect(meanwhile).toEqual([false]);
    expect(readdirSync(holds)).toEqual(sweep ? [] : ['dead']);
  });
});

describe.skipIf(NO_FLOCK)('joinQueue', () => {
  test('takes away the file of a joiner without a place, and no other', async () => {
    const dir = scratch();
    prepareLedger(dir);
    // A shrink's document on its way, whose owner would find nothing to rename.
    for (const name of ['tmp-join-7-a', 'tmp-7-b']) writeFileSync(join(dir, name), '{}');
    const entry = { pid: 1, mb: 1, label: 'next', cwd: '/w', at: 1 };
    const ticket = await joinQueue(dir, 'main', entry, await tryLock());
    if (ticket === undefined || ticket === 'over') return expect.unreachable('it has all the time');
    expect(readdirSync(dir).filter((one) => one.startsWith('tmp-'))).toEqual(['tmp-7-b']);
    expect(readdirSync(join(dir, 'queue'))).toEqual([ticket.name]);
    ticket.release();
  });
});
