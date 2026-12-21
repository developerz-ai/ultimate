// The test process's handle on the supervisor, over REAL processes: an app's exit is reported only
// once everything it printed has been read, through a marker that never reaches the app's tail.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir() — only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API — nothing native joins a path.
import { join } from 'node:path';
import { SUPERVISOR_REPLY_MS, startAppSupervisor } from './e2e-app-process';

const BUN = process.execPath;
const env = { PATH: process.env['PATH'] ?? '' };

/** What the supervisor handed over, as `e2e-spawn.ts`'s tail receives it. */
const collector = () => {
  let text = '';
  return {
    heard: (more: string) => {
      text += more;
    },
    read: () => text,
  };
};

/**
 * A supervisor that runs no app: each `spawn`'s command says what it reports, so the IPC reply and
 * each pipe's mark arrive when the test says. `reply` sends only the IPC exit. `mark <pipe> <id>`
 * writes app `id`'s mark into that one pipe. Every spawn but `reply` then reports ITSELF in full,
 * behind that, so when its own exit is published, everything sent before it has been read.
 */
const SCRIPTED = (output: string): string => `
import { exitMark } from ${JSON.stringify(output)};
process.on('message', (message) => {
  if (message.op !== 'spawn') return;
  const [kind, pipe, target] = message.command;
  if (kind === 'reply') return void process.send({ op: 'exited', id: message.id, code: 7 });
  if (kind === 'mark') (pipe === 'stdout' ? process.stdout : process.stderr).write(exitMark(Number(target)));
  process.send({ op: 'exited', id: message.id, code: 0 });
  process.stdout.write(exitMark(message.id));
  process.stderr.write(exitMark(message.id));
});
process.on('disconnect', () => process.exit(0));
`;

let scratch = '';
beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'x-e2e-supervisor-'));
  await Bun.write(
    join(scratch, 'scripted.ts'),
    SCRIPTED(join(import.meta.dir, 'e2e-app-process-output.ts')),
  );
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe('startAppSupervisor', () => {
  // Review #1797: over real apps, stderr could beat the IPC reply, and a publication that ignored
  // both marks still passed. Here the reply lands FIRST, and each pipe's mark on its own.
  test('an exit replied over IPC stays unpublished until BOTH pipes have carried its mark', async () => {
    const supervisor = startAppSupervisor(undefined, join(scratch, 'scripted.ts'));
    const published = async (app: { readonly exitCode: number | null }): Promise<void> => {
      // real-clock: the scripted supervisor is a real process, answering on the OS's clock.
      while (app.exitCode === null) await new Promise((turn) => setImmediate(turn));
    };
    try {
      const began = performance.now();
      const app = supervisor.spawn(['reply'], import.meta.dir, env);
      // IPC is ordered: once a later spawn's own exit is published, the reply above has landed.
      await published(supervisor.spawn(['probe'], import.meta.dir, env));
      expect(app.exitCode).toBeNull();
      await published(supervisor.spawn(['mark', 'stdout', '1'], import.meta.dir, env));
      expect(app.exitCode).toBeNull();
      await published(supervisor.spawn(['mark', 'stderr', '1'], import.meta.dir, env));
      await published(app);

      expect(app.exitCode).toBe(7);
      // Told by its marks, never by the reply's fallback.
      expect(performance.now() - began).toBeLessThan(SUPERVISOR_REPLY_MS - 500);
    } finally {
      await supervisor.close();
    }
  }, 30_000);

  // Review #1796: the `exited` reply rides IPC and the app's output a pipe; the reply could land
  // first, and a port clash's last line — what `isPortClash` reads — was not in the tail yet.
  test('an app that printed and exited is reported exited only once its output is read', async () => {
    const { heard, read } = collector();
    const supervisor = startAppSupervisor(heard);
    try {
      for (let run = 0; run < 5; run += 1) {
        const last = `X_LAST_LINE_${String(run)}`;
        const app = supervisor.spawn(
          [
            BUN,
            '-e',
            // Awaited writes: `process.stderr.write` is buffered, and `process.exit` drops the buffer.
            "await Bun.write(Bun.stderr, 'x'.repeat(1 << 20)); await Bun.write(Bun.stderr, process.env.LAST); process.exit(1);",
          ],
          import.meta.dir,
          { ...env, LAST: last },
        );
        // real-clock: a real child exits on the OS's clock; looked at every turn, so a report
        // ahead of the output is seen.
        while (app.exitCode === null) await new Promise((turn) => setImmediate(turn));
        expect(read().includes(last)).toBe(true);
      }
    } finally {
      await supervisor.close();
    }
  }, 30_000);

  test('the exit marker never reaches the output an app is judged by', async () => {
    const { heard, read } = collector();
    const supervisor = startAppSupervisor(heard);
    try {
      const began = performance.now();
      const app = supervisor.spawn(
        [BUN, '-e', "console.log('hello'); process.exit(2);"],
        import.meta.dir,
        env,
      );
      // real-clock: a real child exits on the OS's clock.
      while (app.exitCode === null) await new Promise((turn) => setImmediate(turn));
      expect(app.exitCode).toBe(2);
      expect(read()).toBe('hello\n');
      // Told by both pipes' marks, never by the reply's fallback: the marker made it through.
      expect(performance.now() - began).toBeLessThan(SUPERVISOR_REPLY_MS - 500);
    } finally {
      await supervisor.close();
    }
  }, 30_000);
});
