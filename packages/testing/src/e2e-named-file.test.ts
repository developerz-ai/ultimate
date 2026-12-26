// `bun test ./some.e2e.test.ts` with no browser driver ran nothing and exited 0 (#1999). Which run
// is red for it and which goes on saying "skip": the rules here, then real `bun test` processes
// under the app's own preload, because an exit code is what a person or a script reads.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import {
  E2eFileNotRunError,
  e2eFileCommand,
  namesFile,
  runArguments,
  TEST_COUNTED_ENV,
} from './e2e-named-file';
import { psCmdline } from './preload-timeout';
import { tempTree } from './temp-tree';

/** No process there can read another's command line, so a run cannot tell what it was asked for. */
const WINDOWS = process.platform === 'win32';

describe('the command that runs one e2e file', () => {
  const at = (file: string, env = {}) => e2eFileCommand(`/app/${file}`, { cwd: '/app', env });

  test('is x test e2e on that file, run as an install links x', () => {
    expect(at('apps/web/e2e/some.e2e.test.ts')).toBe(
      'bunx x test e2e --filter apps/web/e2e/some.e2e.test.ts',
    );
  });

  test('is spelled by the wrapper that names itself, as the CLI’s own lines are', () => {
    expect(at('e2e/a.e2e.test.ts', { ULTIMATE_CLI_COMMAND: ' ./tools/x ' })).toBe(
      './tools/x test e2e --filter e2e/a.e2e.test.ts',
    );
    expect(at('e2e/a.e2e.test.ts', { ULTIMATE_CLI_COMMAND: ' ' })).toStartWith('bunx x test');
  });

  test('quotes a path a shell would read, and carries none a quote cannot hold', () => {
    expect(at('site/blog/[slug]/page.e2e.test.ts')).toEndWith(
      '--filter "site/blog/[slug]/page.e2e.test.ts"',
    );
    expect(at('site/$(id)/page.e2e.test.ts')).not.toContain('$(id)');
  });

  // `--filter` matches a part of the path from the app's root, where a `../` never stands.
  test('names a file outside the directory by the part every root shares', () => {
    expect(
      e2eFileCommand('/app/apps/web/e2e/a.e2e.test.ts', { cwd: '/app/packages/db', env: {} }),
    ).toBe('bunx x test e2e --filter apps/web/e2e/a.e2e.test.ts');
  });
});

describe('whether the command line names a file', () => {
  const file = '/app/e2e/one.e2e.test.ts';

  test.each([
    './e2e/one.e2e.test.ts',
    'e2e/one.e2e.test.ts',
    '/app/e2e/one.e2e.test.ts',
    'one.e2e.test.ts',
  ])('%s names it', (arg) => {
    expect(namesFile(['bun', 'test', '--timeout', '900', arg], file, '/app')).toBe(true);
  });

  test.each([
    ['nothing at all', []],
    ['the directory', ['./e2e']],
    ['a part of its name', ['one.e2e']],
    ['another file, whose name ends its own', ['ne.e2e.test.ts']],
    ['another file', ['./e2e/two.e2e.test.ts']],
    ['a file of that name elsewhere', ['./web/one.e2e.test.ts']],
    ['a flag', ['--path-ignore-patterns=e2e/one.e2e.test.ts']],
    ['the value of a flag', ['--path-ignore-patterns', 'e2e/one.e2e.test.ts']],
    ['the name of a test', ['--test-name-pattern', 'one.e2e.test.ts']],
    ['the name of a test, in short', ['-t', 'one.e2e.test.ts', './unit.test.ts']],
  ])('%s does not', (_what, args) => {
    expect(namesFile(['bun', 'test', ...args], file, '/app')).toBe(false);
  });

  test('the file does beside such a flag, and after one that takes no value', () => {
    for (const args of [
      ['-t', 'one.e2e.test.ts', './e2e/one.e2e.test.ts'],
      ['--parallel', './e2e/one.e2e.test.ts'],
    ]) {
      expect(namesFile(['bun', 'test', ...args], file, '/app')).toBe(true);
    }
  });

  test('a path that is a file names that one, not another whose path ends the same', () => {
    const nested = '/app/apps/web/e2e/one.e2e.test.ts';
    const names = (arg: string, wanted: string) =>
      namesFile(['bun', 'test', arg], wanted, '/app', (path) => path === file);
    expect(names('e2e/one.e2e.test.ts', file)).toBe(true);
    expect(names('e2e/one.e2e.test.ts', nested)).toBe(false);
    // From the root there is no such file, so it is a filter, and both are what it finds.
    expect(names('one.e2e.test.ts', file)).toBe(true);
    expect(names('one.e2e.test.ts', nested)).toBe(true);
  });

  test('a name with spaces is one argument, and never two that look like it', () => {
    const spaced = '/app/e2e/sign in.e2e.test.ts';
    const names = (...args: string[]) => namesFile(['bun', 'test', ...args], spaced, '/app');
    expect(names('./e2e/sign in.e2e.test.ts')).toBe(true);
    expect(names('./e2e/sign', 'in.e2e.test.ts')).toBe(false);
    expect(names('./e2e/sign  in.e2e.test.ts')).toBe(false);
  });

  // macOS and the BSDs: `ps` prints the arguments with a space between them, quoted nowhere. What
  // may be read two ways names nothing: a wrong "named" is a red run nobody can turn green.
  describe('off a ps line', () => {
    const THERE = new Set([
      '/app',
      '/app/e2e',
      file,
      '/app/unit.test.ts',
      '/app/in.e2e.test.ts',
      '/app/one.e2e.test.ts',
    ]);
    const line = (text: string) =>
      runArguments(
        {
          pid: 2,
          ppid: 1,
          read: (pid) => psCmdline(pid, () => ({ success: true, stdout: `bun test ${text}\n` })),
        },
        { cwd: '/app', exists: (path) => THERE.has(path) },
      );

    test.each([
      './e2e/one.e2e.test.ts',
      '--timeout 900 ./unit.test.ts ./e2e/one.e2e.test.ts',
      '/app/e2e/one.e2e.test.ts',
      'e2e/one.e2e.test.ts --bail',
      '--parallel ./e2e/ ../app/e2e/one.e2e.test.ts',
      './e2e/one.e2e.test.ts -t paints the page',
    ])('%s names it', (text) => {
      expect(namesFile(line(text), file, '/app')).toBe(true);
    });

    test.each([
      '-t no match one.e2e.test.ts ./e2e',
      '-tno match one.e2e.test.ts ./e2e',
      '--test-name-pattern no match one.e2e.test.ts ./e2e',
      '--test-name-pattern=paints| one.e2e.test.ts ./e2e',
      '--path-ignore-patterns old pages/** one.e2e.test.ts',
      '-t paints ./e2e/one.e2e.test.ts',
      // One path with a space in it, or two of which the first is not there.
      './e2e/ ./e2e/sign one.e2e.test.ts',
      './e2e/sign ./e2e/one.e2e.test.ts ./',
      '--preload ./e2e/sign ./e2e/one.e2e.test.ts ./',
      '--preload my setup.ts ./e2e/one.e2e.test.ts',
    ])('%s may not', (text) => {
      expect(namesFile(line(text), file, '/app')).toBe(false);
    });

    test('the end of a name with spaces is not the file beside it that is called so', () => {
      expect(namesFile(line('./sign in.e2e.test.ts ./'), '/app/in.e2e.test.ts', '/app')).toBe(
        false,
      );
      expect(namesFile(line('./sign ./one.e2e.test.ts ./'), '/app/one.e2e.test.ts', '/app')).toBe(
        false,
      );
    });

    test('a name with spaces is never sure to be one', () => {
      const text = './e2e/sign in.e2e.test.ts';
      expect(namesFile(line(text), '/app/e2e/sign in.e2e.test.ts', '/app')).toBe(false);
    });

    test('a --parallel worker started with a pattern still asks its parent', () => {
      const lines: Record<number, string> = {
        1: 'bun test --parallel ./e2e/one.e2e.test.ts',
        2: 'bun test -t paints the page --test-worker',
      };
      const read = (pid: number) =>
        psCmdline(pid, () => ({ success: true, stdout: lines[pid] ?? '' }));
      const place = { cwd: '/app', exists: (path: string) => THERE.has(path) };
      expect(runArguments({ pid: 2, ppid: 1, read }, place)).toContain('./e2e/one.e2e.test.ts');
    });
  });
});

describe('the arguments the run was started with', () => {
  const of = (lines: Readonly<Record<number, string | null>>) =>
    runArguments({ pid: 2, ppid: 1, read: (pid) => lines[pid] ?? null });

  test('are this process’s own', () => {
    expect(of({ 1: 'sh\0', 2: 'bun\0test\0./a.test.ts\0' })).toEqual([
      'bun',
      'test',
      './a.test.ts',
    ]);
  });

  test('are its parent’s for a --parallel worker, whose own name no file', () => {
    const worker = 'bun\0test\0--test-worker\0--isolate\0';
    expect(of({ 1: 'bun\0test\0--parallel\0./a.test.ts\0', 2: worker })).toContain('./a.test.ts');
  });

  test('name nothing where no command line can be read: the run stays a skip', () => {
    expect(of({})).toEqual([]);
  });
});

test('the refusal says what ran nothing, why, and the command', () => {
  const one = new E2eFileNotRunError({ files: ['/app/e2e/a.e2e.test.ts'], cwd: '/app', env: {} });
  expect(one).toBeUltimateError('X_TEST_FIXTURE_UNAVAILABLE');
  expect(one.fix).toBe('bunx x test e2e --filter e2e/a.e2e.test.ts');
  expect(one.cause).toContain('"e2e/a.e2e.test.ts" was named to bun test');
  expect(one.cause).toContain(one.fix);
  const two = new E2eFileNotRunError({
    files: ['/app/e2e/a.e2e.test.ts', '/app/e2e/b.e2e.test.ts'],
    cwd: '/app',
    env: {},
  });
  expect(two.cause).toContain('e2e/b.e2e.test.ts');
  expect(two.fix).toBe('bunx x test e2e');
});

describe('a real bun test with no browser driver', () => {
  const tree = tempTree('e2e-named-file-', { inPackage: join(import.meta.dir, '..') });
  afterAll(() => tree.dispose());

  const TYPES = `import { e2eTest, unitTest } from '${import.meta.dir}/test-types';\n`;
  const NEVER = `async () => { throw new TypeError('the body ran'); }`;
  const FILES = {
    'e2e/one.e2e.test.ts': `${TYPES}e2eTest('paints', ${NEVER});\n`,
    'e2e/nested.e2e.test.ts': `import { describe } from 'bun:test';\n${TYPES}describe('the feed', () => { e2eTest('paints', ${NEVER}); });\n`,
    // One of its tests runs without a browser: the file was tested, and its skip is in the counts.
    'e2e/mixed.e2e.test.ts': `${TYPES}e2eTest('paints', ${NEVER});\nunitTest('adds', () => {});\n`,
    // The author's own skip, for the author's own reason.
    'e2e/author.e2e.test.ts': `import { test } from 'bun:test';\ntest.skip('later', () => {});\n`,
    'e2e/sign in.e2e.test.ts': `${TYPES}e2eTest('paints', ${NEVER});\n`,
    'unit.test.ts': `${TYPES}unitTest('adds', () => {});\n`,
  };

  const SPACED = './e2e/sign in.e2e.test.ts';

  const run = async (args: readonly string[], env: Record<string, string | undefined> = {}) => {
    for (const [name, source] of Object.entries(FILES)) {
      await Bun.write(join(tree.path, name), source);
    }
    const preload = ['--preload', join(import.meta.dir, 'preload.ts')];
    const child = tree.spawn([process.execPath, 'test', ...preload, ...args], {
      cwd: tree.path,
      // Unset: the gate that runs THIS file counts for itself, and its children would inherit that.
      env: { [TEST_COUNTED_ENV]: undefined, CLAUDECODE: undefined, AGENT: undefined, ...env },
      timeout: 60_000,
    });
    const [stderr, , code] = await Promise.all([
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
      child.exited,
    ]);
    return { code, stderr };
  };

  test.skipIf(WINDOWS).each([
    ['one file', ['./e2e/one.e2e.test.ts'], ['e2e/one.e2e.test.ts']],
    // Without `/proc` nobody can tell that this is one argument.
    ...(process.platform === 'linux'
      ? [['a file with a space in its name', [SPACED], [SPACED.slice(2)]] as const]
      : []),
    [
      'a file whose tests stand in a describe',
      ['./e2e/nested.e2e.test.ts'],
      ['e2e/nested.e2e.test.ts'],
    ],
    [
      'a file beside one that passes',
      ['./e2e/one.e2e.test.ts', './unit.test.ts'],
      ['e2e/one.e2e.test.ts'],
    ],
    [
      'files on parallel workers',
      ['--parallel=2', './e2e/one.e2e.test.ts', './e2e/nested.e2e.test.ts'],
      ['e2e/one.e2e.test.ts', 'e2e/nested.e2e.test.ts'],
    ],
  ])(
    'naming %s that ran nothing is red, with the command',
    async (_what, args, files) => {
      // As an agent runs it: Bun then prints no skip's name, and never an error's `fix`. What is left
      // is the message, so the command has to stand in the cause.
      const { code, stderr } = await run(args, { CLAUDECODE: '1' });
      expect({ code, stderr }).toMatchObject({ code: 1 });
      expect(stderr).not.toContain('(skip)');
      expect(stderr).toContain('X_TEST_FIXTURE_UNAVAILABLE');
      expect(stderr).toContain('bunx x test e2e');
      for (const file of files) expect(stderr).toContain(file);
      expect(stderr).not.toContain('the body ran');
    },
    90_000,
  );

  test.each([
    ['the whole suite, which finds the file by itself', []],
    ['its directory', ['./e2e/']],
    ['a file in which another test ran', ['./e2e/mixed.e2e.test.ts']],
    ['a file whose author skipped its tests', ['./e2e/author.e2e.test.ts']],
    ['a run in which its name is only the value of a flag', ['-t', 'one.e2e.test.ts', 'e2e/one']],
    ['a run in which it ends such a value', ['-t', 'paints| one.e2e.test.ts', './e2e/']],
  ])(
    '%s goes on saying skip',
    async (_what, args) => {
      const { code, stderr } = await run(args);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      expect(stderr).toMatch(/^ [1-9]\d* skip$/m);
      expect(stderr).not.toContain('X_TEST_FIXTURE_UNAVAILABLE');
    },
    90_000,
  );

  test.if(WINDOWS)(
    'naming a file on Windows goes on saying skip, with the command',
    async () => {
      const { code, stderr } = await run(['./e2e/one.e2e.test.ts']);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      expect(stderr).toContain('bunx x test e2e --filter e2e/one.e2e.test.ts');
      expect(stderr).not.toContain('X_TEST_FIXTURE_UNAVAILABLE');
    },
    90_000,
  );

  test('a run that says it counts for itself gets the skip, named files and all', async () => {
    const { code, stderr } = await run(['./e2e/one.e2e.test.ts'], { [TEST_COUNTED_ENV]: '1' });
    expect({ code, stderr }).toMatchObject({ code: 0 });
    // The command is in the skip's own name, so the counting run can show it.
    expect(stderr).toContain('bunx x test e2e --filter e2e/one.e2e.test.ts');
  }, 90_000);
});
