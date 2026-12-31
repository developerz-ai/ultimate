// One opener at a time for an embedded data directory, across processes: the next one waits its
// turn, a killed one holds nothing, and a wait that runs out names who has it.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun changes no file mode, and an in-place write is exercised in the same turn.
import { chmodSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises'; // why: `Bun.file().delete()` reports a missing file as a throw.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { isUltimateError } from '@ultimat3/core';
import { tempTrees } from '@ultimat3/testing';
import { controlStamp, dataDirWanted, holdDataDir, lostDataDir } from './dev-data-dir-lock';
import { flockBinding } from './heavy-flock';

// flock(2) does not exist on Windows, where a directory is opened as before (`heavy-flock.ts`).
const FLOCK = (await flockBinding()).ok;
const MODULE = join(import.meta.dir, 'dev-data-dir-lock.ts');
/** Another process starts and ends on its own time. */
const TIMEOUT_MS = 30_000;

const trees = tempTrees();
const children: Bun.Subprocess[] = [];
afterAll(async () => {
  for (const child of children) child.kill('SIGKILL');
  await Promise.all(children.map((child) => child.exited));
  await trees.dispose();
});

const dataDir = (): string => join(trees.make('data-dir-lock-'), '.x/pgdata');

/** A process that takes `dir`, runs `then`, says what `then` says, and stays. */
async function holder(dir: string, then = "console.log('held')") {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { holdDataDir } = await import(${JSON.stringify(MODULE)});
const hold = await holdDataDir(process.argv[1]);
${then};
setInterval(() => {}, 60_000);`,
      dir,
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' },
  );
  children.push(child);
  const { value } = await child.stdout.getReader().read();
  return { child, said: new TextDecoder().decode(value).trim() };
}

const refusalOf = (run: Promise<unknown>) =>
  run.then(
    () => expect.unreachable('a second opener was let in'),
    (error: unknown) =>
      isUltimateError(error) ? error : expect.unreachable(`an uncoded throw: ${String(error)}`),
  );

describe.skipIf(!FLOCK)('unit · an embedded data directory has one opener', () => {
  test(
    'a second process is refused while the first has it, naming its pid and the directory',
    async () => {
      const dir = dataDir();
      const { child } = await holder(dir);
      const refused = await refusalOf(holdDataDir(dir, undefined, 0));
      expect(refused.code).toBe('X_DB_LOCK_TIMEOUT');
      expect(refused.cause).toStartWith(`pid ${String(child.pid)} has the embedded database at `);
      expect(refused.cause).toContain(dir);
      expect(refused.fix).toStartWith(`ps -o pid,etime,args -p ${String(child.pid)} `);
    },
    TIMEOUT_MS,
  );

  test(
    'a killed holder holds nothing, and neither does a process it started',
    async () => {
      const dir = dataDir();
      const { child, said } = await holder(
        dir,
        `const kept = Bun.spawn(['sleep', '60'], { stdio: ['ignore', 'ignore', 'ignore'] });
console.log(kept.pid)`,
      );
      child.kill('SIGKILL');
      await child.exited;
      try {
        (await holdDataDir(dir, undefined, 0)).release();
      } finally {
        process.kill(Number(said), 'SIGKILL');
      }
    },
    TIMEOUT_MS,
  );

  test(
    'openers take turns: the one that waits gets it before the one that had it asks again',
    async () => {
      const dir = dataDir();
      const first = await holdDataDir(dir);
      const order: string[] = [];
      const second = holdDataDir(dir).then((hold) => {
        order.push('second');
        return hold;
      });
      while (!(await dataDirWanted(dir))) await Bun.sleep(1); // real-clock: the wait is a poll
      first.release();
      const again = holdDataDir(dir).then((hold) => {
        order.push('first again');
        return hold;
      });
      (await second).release();
      (await again).release();
      expect(order).toEqual(['second', 'first again']);
    },
    TIMEOUT_MS,
  );

  // Root's in a container over the folder, 0644: opened with no lock, two had one database open.
  test.skipIf(process.getuid?.() === 0)(
    'lock files only their owner may write are the same lock',
    async () => {
      const dir = dataDir();
      const first = await holdDataDir(dir);
      for (const suffix of ['.lock', '.next']) chmodSync(`${dir}${suffix}`, 0o444);
      expect((await refusalOf(holdDataDir(dir, undefined, 0))).code).toBe('X_DB_LOCK_TIMEOUT');
      expect(await dataDirWanted(dir)).toBe(false);
      first.release();
      const second = await holdDataDir(dir, undefined, 0);
      expect((await refusalOf(holdDataDir(dir, undefined, 0))).code).toBe('X_DB_LOCK_TIMEOUT');
      second.release();
    },
  );

  test('a holder sees a waiter, and only while one waits', async () => {
    const dir = dataDir();
    const hold = await holdDataDir(dir);
    expect(await dataDirWanted(dir)).toBe(false);
    let seen: boolean | undefined;
    const waiting = holdDataDir(dir, async () => {
      seen ??= await dataDirWanted(dir);
      if (seen) hold.release();
    });
    const next = await waiting;
    expect(seen).toBe(true);
    expect(await dataDirWanted(dir)).toBe(false);
    next.release();
  });

  test('a lock deleted while it is waited for is not taken: the one at the path is', async () => {
    const dir = dataDir();
    const first = await holdDataDir(dir);
    const order: string[] = [];
    const second = holdDataDir(dir).then((hold) => {
      order.push('second');
      return hold;
    });
    while (!(await dataDirWanted(dir))) await Bun.sleep(1); // real-clock: the wait is a poll
    for (const suffix of ['.lock', '.next']) await rm(`${dir}${suffix}`);
    // Its holder is told, by the hold and by the path.
    expect(first.isCurrent()).toBe(false);
    expect(lostDataDir()).toBe(dir);
    expect(await dataDirWanted(dir)).toBe(true);

    const third = await holdDataDir(dir, undefined, 0);
    first.release();
    // Until it waits for the third: it had the first one's lock by then, and gave it back.
    while (!(await dataDirWanted(dir))) await Bun.sleep(1); // real-clock: the wait is a poll
    order.push('third done');
    third.release();
    const got = await second;
    expect(order).toEqual(['third done', 'second']);
    expect(got.isCurrent()).toBe(true);
    got.release();
  });

  test.each([
    ['deleted', undefined],
    ['replaced by another one', 'another database'],
  ])('the database alone %s, its lock left: the holder is told', async (_what, instead) => {
    const dir = dataDir();
    const control = join(dir, 'global/pg_control');
    await Bun.write(control, 'opened');
    await Bun.write(join(dir, 'postmaster.pid'), 'opened');
    const hold = await holdDataDir(dir);
    try {
      hold.opened();
      // A checkpoint can change the bytes without changing the file size or clock tick.
      writeFileSync(control, 'edited');
      expect(controlStamp(dir)).toEndWith(`:${Buffer.from('edited').toString('base64')}`);
      expect([hold.isUntouched(), lostDataDir()]).toEqual([false, undefined]);
      hold.wrote(controlStamp(dir) ?? expect.unreachable('no control file'));
      expect([hold.isUntouched(), lostDataDir()]).toEqual([true, undefined]);
      await rm(dir, { recursive: true });
      if (instead !== undefined) await Bun.write(control, instead);
      expect([hold.isCurrent(), lostDataDir()]).toEqual([false, dir]);
      expect(await dataDirWanted(dir)).toBe(true);
    } finally {
      hold.release();
    }
    expect(lostDataDir()).toBeUndefined();
  });

  test('deleted before the hold could look at it: the holder is told, not refused', async () => {
    const dir = dataDir();
    const hold = await holdDataDir(dir);
    hold.opened();
    expect([hold.isCurrent(), lostDataDir()]).toEqual([false, dir]);
    expect(await dataDirWanted(dir)).toBe(true);
    hold.release();
  });

  test('a holder on another host is named with it: its pid means nothing here', async () => {
    const dir = dataDir();
    const hold = await holdDataDir(dir);
    await Bun.write(`${dir}.lock`, '32 3f2a9c x mcp serve');
    const refused = await refusalOf(holdDataDir(dir, undefined, 0));
    expect(refused.cause).toStartWith(
      'pid 32 (x mcp serve) on 3f2a9c (a container or a machine this folder is shared with) has the ',
    );
    expect(refused.fix).toStartWith('cat ');
    hold.release();
  });

  test('a wait its caller ends leaves the turn to the next opener', async () => {
    const dir = dataDir();
    const hold = await holdDataDir(dir);
    const stop = new RangeError('the caller stops');
    const ended = await holdDataDir(dir, () => Promise.reject(stop)).catch(
      (error: unknown) => error,
    );
    expect(ended).toBe(stop);
    expect(await dataDirWanted(dir)).toBe(false);
    hold.release();
    // Twice is once: the descriptor may be another file's by now.
    hold.release();
    (await holdDataDir(dir, undefined, 0)).release();
  });
});

test('a place that takes no lock file is opened as before, and never kept between calls', async () => {
  const root = trees.make('data-dir-lock-');
  await Bun.write(join(root, 'a-file'), '');
  const dir = join(root, 'a-file/pgdata');
  (await holdDataDir(dir, undefined, 0)).release();
  expect(await dataDirWanted(dir)).toBe(true);
});
