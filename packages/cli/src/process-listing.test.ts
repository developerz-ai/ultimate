// The process table a killer reads: only where `/proc` numbers processes the way `kill` does.

import { describe, expect, spyOn, test } from 'bun:test';
import { environOf, type ProcfsEntry, procfsEntry, procfsProcesses } from './process-listing';

const HAS_PROCFS = await Bun.file('/proc/self/environ').exists();

test.skipIf(!HAS_PROCFS)('this process is in the listing, under the pid it has', async () => {
  const listed = await procfsProcesses('NO_SUCH_MARKER=');
  expect(listed?.some((one) => one.pid === process.pid)).toBe(true);
});

// `unshare --pid` without a /proc of its own: a gate there killed two processes that were not its.
test.skipIf(!HAS_PROCFS)(
  'a /proc of another pid namespace lists nobody, and is an answer',
  async () => {
    expect(await procfsProcesses('NO_SUCH_MARKER=', async () => process.pid + 1)).toEqual([]);
  },
);

describe('a program the kernel is still loading', () => {
  /** What it answers, look by look; the last answer stays. */
  const entry = (
    environ: readonly string[],
    loaded: readonly boolean[],
    program = true,
  ): { readonly answers: ProcfsEntry; readonly asked: () => number } => {
    let looks = 0;
    let questions = 0;
    return {
      answers: {
        environ: async () => environ[Math.min(looks++, environ.length - 1)],
        isLoaded: async () => loaded[Math.min(questions++, loaded.length - 1)] ?? false,
        hasProgram: async () => program,
      },
      asked: () => looks,
    };
  };

  test('is asked again until it says what it was started with', async () => {
    const { answers } = entry(['', '', '', 'TAG=1\0'], [false]);
    expect(await environOf(answers)).toBe('TAG=1\0');
  });

  test('and once more where it was loaded between the two questions', async () => {
    const { answers } = entry(['', 'TAG=1\0'], [true]);
    expect(await environOf(answers)).toBe('TAG=1\0');
  });

  test('one started without an environment is not waited for', async () => {
    const { answers, asked } = entry([''], [true]);
    expect(await environOf(answers)).toBe('');
    expect(asked()).toBe(2);
  });

  test('nor one that is over, nor a kernel thread', async () => {
    const { answers, asked } = entry([''], [false], false);
    expect(await environOf(answers)).toBe('');
    expect(asked()).toBe(2);
  });

  test('one that never says anything holds a listing for a moment only', async () => {
    const { answers } = entry([''], [false]);
    expect(await environOf(answers, 20)).toBe('');
  });

  test('nor does it hold one whose clock a test has stopped', async () => {
    const now = spyOn(performance, 'now').mockReturnValue(1);
    try {
      expect(await environOf(entry([''], [false]).answers, 20)).toBe('');
    } finally {
      now.mockRestore();
    }
  }, 5_000);

  // Asked once, two in five of these said nothing.
  test.skipIf(!HAS_PROCFS)(
    'a real one, asked the moment it was started',
    async () => {
      let silent = 0;
      for (let turn = 0; turn < 60; turn += 1) {
        const started = Bun.spawn(['sleep', '20'], {
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 25_000,
        });
        if (!(await environOf(procfsEntry(started.pid)))) silent += 1;
        started.kill('SIGKILL');
        await started.exited;
      }
      expect(silent).toBe(0);
    },
    30_000,
  );

  test.skipIf(!HAS_PROCFS)(
    'a real one without an environment has none',
    async () => {
      const bare = Bun.spawn(['sleep', '20'], {
        env: {},
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 25_000,
      });
      const from = performance.now();
      expect(await environOf(procfsEntry(bare.pid), 20_000)).toBe('');
      // It was told from one still loading, and not waited for to the end.
      expect(performance.now() - from).toBeLessThan(10_000);
      bare.kill('SIGKILL');
      await bare.exited;
    },
    30_000,
  );
});
