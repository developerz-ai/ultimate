// A gate ended by a signal takes everything its steps started with it, SIGKILL included, and only
// that: a real gate, in a process of its own, over a real tree that ignores what it can.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { Runner } from './exec';
import { watchGate } from './verify-orphans';
import { ORPHAN_MARK } from './verify-orphans-fixture';
import { runPids } from './verify-tagged';

const FIXTURE = join(import.meta.dir, 'verify-orphans-fixture.ts');

/** Live processes whose environment names `mark`: a zombie's is empty, so only the living match. */
async function marked(mark: string): Promise<readonly number[]> {
  const pids: number[] = [];
  for await (const entry of new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false })) {
    const environ = await Bun.file(`/proc/${entry}/environ`)
      .text()
      .catch(() => '');
    if (environ.split('\0').includes(`${ORPHAN_MARK}=${mark}`)) pids.push(Number(entry));
  }
  return pids;
}

/** Whether exactly `count` of them live, asked until they do or `ms` is over. */
async function reaches(mark: string, count: number, ms: number): Promise<boolean> {
  for (const until = Bun.nanoseconds() + ms * 1e6; Bun.nanoseconds() < until; ) {
    if ((await marked(mark)).length === count) return true;
    // real-clock: processes start, die and are reaped on the kernel's time
    await Bun.sleep(25);
  }
  return false;
}

/** Every mark a test started, so a red one leaves nothing on the machine either. */
const marks: string[] = [];
afterEach(async () => {
  for (const mark of marks.splice(0)) for (const pid of await marked(mark)) process.kill(pid, 9);
});

/** The shell and its three sleeps. */
const TREE = 4;

function start(mode: 'hangs' | 'leaves' | 'collects') {
  const mark = crypto.randomUUID();
  marks.push(mark);
  // A group of its own, as a shell gives a job: `kill -9 -<group>` then ends the gate and not us.
  const gate = Bun.spawn(['bun', FIXTURE, mark, mode], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return { mark, gate };
}

// `/proc` and `setsid` are Linux's; the watcher itself runs on macOS too, over `ps`.
describe.skipIf(process.platform !== 'linux')('a gate that is killed', () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGKILL'] as const) {
    test(`${signal}: every process its step started is gone, re-parented and deaf ones too`, async () => {
      const { mark, gate } = start('hangs');
      expect(await reaches(mark, TREE, 20_000)).toBe(true);
      process.kill(gate.pid, signal);
      await gate.exited;
      // The caller still reads which signal ended it: nothing here handles one.
      expect(gate.signalCode).toBe(signal);
      expect(await reaches(mark, 0, 10_000)).toBe(true);
    }, 40_000);
  }

  test('SIGKILL to its whole process group: what is in another session is gone too', async () => {
    const { mark, gate } = start('hangs');
    expect(await reaches(mark, TREE, 20_000)).toBe(true);
    process.kill(-gate.pid, 'SIGKILL');
    expect(await reaches(mark, 0, 10_000)).toBe(true);
  }, 40_000);

  test('the gate beside it keeps its own', async () => {
    const [one, other] = [start('hangs'), start('hangs')];
    expect(await reaches(one.mark, TREE, 20_000)).toBe(true);
    expect(await reaches(other.mark, TREE, 20_000)).toBe(true);
    process.kill(one.gate.pid, 'SIGKILL');
    expect(await reaches(one.mark, 0, 10_000)).toBe(true);
    expect(await marked(other.mark)).toHaveLength(TREE);
    process.kill(other.gate.pid, 'SIGKILL');
    expect(await reaches(other.mark, 0, 10_000)).toBe(true);
  }, 60_000);

  test('one still running keeps its children, however often it collects its garbage', async () => {
    // The pipe is all that says the gate is alive: closed by a finalizer, it would end a healthy run.
    expect(await start('collects').gate.exited).toBe(0);
  }, 40_000);

  test('one that ends by itself is left as it is: a process it leaves running runs on', async () => {
    const { mark, gate } = start('leaves');
    expect(await gate.exited).toBe(0);
    // real-clock: a wrong sweep would come in this window
    await Bun.sleep(2_500);
    expect(await marked(mark)).toHaveLength(1);
  }, 40_000);
});

test('a run is the whole id behind the @, in either listing, and no other run is in it', () => {
  const pids = (runId: string) =>
    runPids(
      [
        { pid: 1, environ: 'PATH=/bin\0ULTIMATE_VERIFY_STEP=e2e@0123abcd\0HOME=/root' },
        { pid: 2, environ: 'ULTIMATE_VERIFY_STEP=unit@ffffffff e2e@0123abcd' },
        { pid: 3, environ: 'bun test ULTIMATE_VERIFY_STEP=live@0123abcd HOME=/root' },
        { pid: 4, environ: 'ULTIMATE_VERIFY_STEP=e2e@ffffffff' },
        { pid: 5, environ: 'ULTIMATE_VERIFY_STEP=x-upgrade-77' },
        { pid: 6, environ: 'NOTE=e2e@0123abcd\0ULTIMATE_VERIFY_STEP=' },
        { pid: 7, environ: '' },
      ],
      runId,
    );
  expect(pids('0123abcd')).toEqual([1, 2, 3]);
  expect(pids('ffffffff')).toEqual([2, 4]);
  expect(pids('abcd')).toEqual([]);
});

test('a runner that starts no process starts no watcher', async () => {
  const started: { readonly runId: string; readonly over: AbortSignal }[] = [];
  const watch = watchGate('0123abcd', (runId, over) => started.push({ runId, over }));
  const result = { command: [], code: 0, ok: true, stdout: '', stderr: '', durationMs: 0 };
  const quiet: Runner = async () => result;
  await watch.over(quiet)(['bun'], { cwd: '/' });
  expect(started).toEqual([]);
  const spawning: Runner = async (_, options) => {
    options.onSpawn?.(1);
    options.onSpawn?.(2);
    return result;
  };
  const told: number[] = [];
  await watch.over(spawning)(['bun'], { cwd: '/', onSpawn: (pid) => told.push(pid) });
  expect(started.map((one) => one.runId)).toEqual(['0123abcd']);
  expect(started[0]?.over.aborted).toBe(false);
  expect(told).toEqual([1, 2]);
  watch.done();
  expect(started[0]?.over.aborted).toBe(true);
});
