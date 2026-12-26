// Real Bun children distinguish an explicit file from discovery and framework runs.

import { expect, test } from 'bun:test';
// why: Bun ships no mkdtemp or recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os'; // why: Bun exposes no temp-directory root.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { E2E_NAMED_OPT_OUT_ENV, failsWithoutDriver } from './e2e-named-files';
import { readCmdline } from './preload-timeout';

const HELPERS = join(import.meta.dir, 'test-types.ts');
const NAMED = './named file.e2e.test.ts';
const OTHER = './other.e2e.test.ts';
const PLAIN = './plain.test.ts';
const FIX = 'bunx x test e2e --filter <file>';
const BODY = 'driverless fixture body ran';
const FIXTURE = `import { expect } from 'bun:test';
import { e2eTest } from ${JSON.stringify(HELPERS)};
e2eTest('driverless case', async () => {
  console.log(${JSON.stringify(BODY)});
  expect.unreachable(${JSON.stringify(BODY)});
});
`;

async function runFixture(args: readonly string[], optOut = false) {
  const dir = await mkdtemp(join(tmpdir(), 'e2e-named-file-'));
  try {
    const report = join(dir, 'report.xml');
    await Promise.all([
      Bun.write(join(dir, NAMED), FIXTURE),
      Bun.write(join(dir, OTHER), FIXTURE),
      Bun.write(join(dir, PLAIN), FIXTURE),
      Bun.write(join(dir, 'preload.e2e.test.ts'), '// Intentionally does not register tests.\n'),
    ]);
    const child = Bun.spawn(
      [process.execPath, 'test', '--reporter=junit', `--reporter-outfile=${report}`, ...args],
      {
        cwd: dir,
        env: { ...Bun.env, [E2E_NAMED_OPT_OUT_ENV]: optOut ? '1' : undefined },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const output = `${stdout}\n${stderr}`;
    expect(output).not.toContain(BODY);
    return { code, output, report: await Bun.file(report).text() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function expectSkipName(report: string): void {
  expect(report).toContain(
    'driverless case (no browser driver: bunx x test e2e --filter &lt;file&gt;)',
  );
  expect(report).not.toContain('x e2e');
}

const exactArgv = readCmdline(process.pid, true) !== null;

test('an exact file path must be positional and match the current e2e file', () => {
  const decision = (...args: string[]) =>
    failsWithoutDriver({
      env: {},
      current: NAMED,
      read: () => ['bun', 'test', ...args].join('\0'),
    });
  expect(decision('./suite/../named file.e2e.test.ts')).toBe(true);
  expect(decision(join(process.cwd(), NAMED))).toBe(true);
  expect(decision(OTHER)).toBe(false);
  expect(decision('-t', NAMED)).toBe(false);
  expect(decision('--preload', NAMED)).toBe(false);
});

test('a worker without readable parent selectors skips, and the marker avoids reading argv', () => {
  const worker = 'bun\0test\0--test-worker\0';
  const read = (pid = process.pid) => (pid === process.pid ? worker : null);
  expect(failsWithoutDriver({ current: NAMED, env: {}, read })).toBe(false);
  expect(
    failsWithoutDriver({
      current: NAMED,
      env: { [E2E_NAMED_OPT_OUT_ENV]: '1' },
      read: () => expect.unreachable('the marker precludes an argv read'),
    }),
  ).toBe(false);
});

test.skipIf(!exactArgv)(
  'a directly named e2e file fails with the full command',
  async () => {
    const { code, output } = await runFixture([NAMED]);
    expect(code).toBe(1);
    expect(output).toContain(' 0 pass');
    expect(output).toContain(' 1 fail');
    expect(output).toContain(FIX);
  },
  20_000,
);

test('a framework-named file skips, with the command in its JUnit test name', async () => {
  const { code, output, report } = await runFixture([NAMED], true);
  expect(code).toBe(0);
  expect(output).toContain(' 0 pass');
  expect(output).toContain(' 1 skip');
  expect(output).toContain(' 0 fail');
  expectSkipName(report);
}, 20_000);

test('directory selection skips every driverless case', async () => {
  const { code, output, report } = await runFixture(['./']);
  expect(code).toBe(0);
  expect(output).toContain(' 0 pass');
  expect(output).toContain(' 3 skip');
  expect(output).toContain(' 0 fail');
  expectSkipName(report);
}, 20_000);

test('a bare filename is a substring filter, even if it matches the current file exactly', async () => {
  const { code, output, report } = await runFixture([NAMED.slice(2)]);
  expect(code).toBe(0);
  expect(output).toContain(' 1 skip');
  expect(output).toContain(' 0 fail');
  expectSkipName(report);
}, 20_000);

test('a matching name-pattern operand is not a file selector', async () => {
  // The e2e test name still matches the first alternative, so Bun reports its skip.
  const { code, output, report } = await runFixture([
    '-t',
    `driverless case|${NAMED}`,
    'named file',
  ]);
  expect(code).toBe(0);
  expect(output).toContain(' 1 skip');
  expect(output).toContain(' 0 fail');
  expectSkipName(report);
}, 20_000);

test('a preload operand with an e2e suffix is not a file selector', async () => {
  const { code, output, report } = await runFixture([
    '--preload',
    './preload.e2e.test.ts',
    'other.e2e',
  ]);
  expect(code).toBe(0);
  expect(output).toContain(' 1 skip');
  expect(output).toContain(' 0 fail');
  expectSkipName(report);
}, 20_000);

test.skipIf(!exactArgv)(
  'an explicit selector only makes its own file fail',
  async () => {
    const { code, output, report } = await runFixture([NAMED, PLAIN]);
    expect(code).toBe(1);
    expect(output).toContain(' 1 skip');
    expect(output).toContain(' 1 fail');
    expect(output).toContain(FIX);
    expectSkipName(report);
  },
  20_000,
);

test.skipIf(!exactArgv || readCmdline(process.ppid, true) === null)(
  'parallel workers use their Bun test parent selectors, not the assigned files',
  async () => {
    const { code, output, report } = await runFixture(['--parallel=2', NAMED, PLAIN]);
    expect(code).toBe(1);
    expect(output).toContain(' 1 skip');
    expect(output).toContain(' 1 fail');
    expect(output).toContain(FIX);
    expectSkipName(report);
  },
  20_000,
);

test('parallel discovery does not turn worker assignments into explicit selections', async () => {
  const { code, output } = await runFixture(['--parallel=2', './']);
  expect(code).toBe(0);
  expect(output).toContain(' 3 skip');
  expect(output).toContain(' 0 fail');
}, 20_000);
