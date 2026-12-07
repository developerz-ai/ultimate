// The one subprocess boundary, from both ends: a program that runs, and a program that is not
// there. The second is the case `x deploy` hits on a machine without `docker`, and it reached the
// user as `Error: Executable not found in $PATH` — no code, no fix, from the boundary whose own
// header says the "command not found" failure mode is identical everywhere.

import { describe, expect, test } from 'bun:test';
// why: Bun has no synchronous file write; the observer is a synchronous callback.
import { writeFileSync } from 'node:fs';
// why: Bun ships no temp-directory primitive.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';

/** Thrown values are read as data: `expect(fn).toThrow(Class)` passes in Bun 1.4.0 on a RETURN. */
const thrownBy = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await run();
  } catch (error) {
    return error as unknown as Record<string, unknown>;
  }
  return {};
};

describe('unit · the CLI subprocess boundary', () => {
  test('a program that exists runs, and its output comes back', async () => {
    const result = await exec(['bun', '--version'], { cwd: import.meta.dir });
    expect(result.ok).toBe(true);
    expect(result.code).toBe(0);
    expect(result.stdout.trim().length).toBeGreaterThan(0);
  });

  test('a program that is not on PATH is a coded refusal naming the program', async () => {
    const thrown = await thrownBy(() =>
      exec(['definitely-not-a-real-binary-xyz', '--help'], { cwd: import.meta.dir }),
    );
    expect(thrown['code']).toBe('X_CLI_UNEXPECTED');
    expect(String(thrown['cause'])).toContain('definitely-not-a-real-binary-xyz');
    // The dead end this replaces: `dispatch.ts` rendered the bare Error as X_CLI_UNEXPECTED with
    // `fix: x doctor --json`, and `runDoctor` checks nothing about an absent binary.
    expect(String(thrown['fix'])).toContain('definitely-not-a-real-binary-xyz');
    expect(String(thrown['fix'])).not.toBe('x doctor --json');
  });

  // Axiom 4 inverted a second way: the program name was interpolated into the fix line twice,
  // unquoted, so a name holding a space pasted back as two arguments and `command -v` answered
  // about the first word. `quoteArg` is the CLI's one POSIX quoter and both references take it.
  test('a program name with a space still produces a runnable fix', async () => {
    const name = 'definitely not a real binary xyz';
    const thrown = await thrownBy(() => exec([name, '--help'], { cwd: import.meta.dir }));
    expect(thrown['code']).toBe('X_CLI_UNEXPECTED');
    expect(String(thrown['fix'])).toStartWith(`bun --print 'Bun.which("${name}")'`);
    // Runnable as written: the lookup answers that the program is not on PATH.
    const shell = Bun.spawnSync(['sh', '-c', String(thrown['fix'])], { timeout: 10_000 });
    expect(shell.stdout.toString().trim()).toBe('null');
    expect(String(thrown['fix'])).toContain(`install '${name}'`);
  });

  test('an empty command is a caller bug, coded like every other CLI failure', async () => {
    const thrown = await thrownBy(() => exec([], { cwd: import.meta.dir }));
    expect(thrown['code']).toBe('X_CLI_UNEXPECTED');
    expect(String(thrown['cause'])).toContain('empty command');
  });

  test('an `env` override of `undefined` unsets a key the parent process actually has', async () => {
    // The case `test-dotenv.ts`'s `testEnvOverrides` exists for: a key inherited from `Bun.env`
    // must not reach the child at all, and `{ ...Bun.env, ...options.env }` cannot express that —
    // `Bun.env` is always the base, so a key simply absent from `options.env` survives from it.
    const marker = 'X_EXEC_TEST_ENV_DELETE_PROBE';
    process.env[marker] = 'present-in-parent';
    try {
      const result = await exec(['bun', '-e', `console.log(process.env['${marker}'] ?? 'gone')`], {
        cwd: import.meta.dir,
        env: { [marker]: undefined },
      });
      expect(result.stdout.trim()).toBe('gone');
    } finally {
      delete process.env[marker];
    }
  });

  test('a string `env` override still sets/overrides the child, unaffected by delete support', async () => {
    const result = await exec(
      ['bun', '-e', "console.log(process.env['X_EXEC_TEST_ENV_SET_PROBE'])"],
      { cwd: import.meta.dir, env: { X_EXEC_TEST_ENV_SET_PROBE: 'set-for-child' } },
    );
    expect(result.stdout.trim()).toBe('set-for-child');
  });
});

describe('unit · the pid at spawn', () => {
  test('onSpawn hears the real child pid, before the run settles', async () => {
    const pids: number[] = [];
    const result = await exec(['sh', '-c', 'echo $$'], {
      cwd: process.cwd(),
      onSpawn: (pid) => pids.push(pid),
    });
    expect(pids).toEqual([Number(result.stdout.trim())]);
  });
});

describe('unit · output as it arrives', () => {
  test('onOutput hears each piece as it is printed, adding up to what the run returns', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-exec-output-'));
    try {
      const heard = { stdout: '', stderr: '' };
      const ack = join(root, 'heard');
      // The child waits — bounded, so a regression cannot leave it behind — for the observer to
      // have heard its first line, and says whether it was heard: a pipe told only at EOF is not.
      const script = `printf "one\\n"; i=0; while [ ! -e '${ack}' ] && [ $i -lt 300 ]; do sleep 0.01; i=$((i+1)); done; if [ -e '${ack}' ]; then printf "heard\\n" >&2; else printf "unheard\\n" >&2; fi; printf "three"`;
      const result = await exec(['sh', '-c', script], {
        cwd: process.cwd(),
        onOutput: (stream, text) => {
          heard[stream] += text;
          if (heard.stdout === 'one\n') writeFileSync(ack, '');
        },
      });
      expect(heard).toEqual({ stdout: 'one\nthree', stderr: 'heard\n' });
      expect([result.stdout, result.stderr]).toEqual([heard.stdout, heard.stderr]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);
});
