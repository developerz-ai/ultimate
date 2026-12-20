// The test process's handle on the supervisor, over REAL processes: an app's exit is reported only
// once everything it printed has been read, through a marker that never reaches the app's tail.

import { describe, expect, test } from 'bun:test';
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

describe('startAppSupervisor', () => {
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
