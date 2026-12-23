// A `bun test` process that exits 0 before it finishes: `process.exit(0)` in one test, and every
// test after it, in that file and in the rest of the process's files, never runs. Real processes
// over real files, through each runner that spawns them: `unit`'s slices, the serial suites, the
// parallel ones and `x test`.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { ExecResult, Runner } from './exec';
import { exec } from './exec';
import type { Finding } from './output';
import { judgeFinished } from './test-finished';
import { runShards } from './test-shards';
import { runCovered } from './verify-coverage-run';
import { runParallel } from './verify-test-run';
import { bareTestStep, resetTestDiscovery } from './verify-tests';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BUN = "import { expect, test } from 'bun:test';\n";
const FINE = `${BUN}test('fine', () => {});\n`;
/** Test 2 leaves; test 3 is false, and nobody was told. */
const LEAVES = `${BUN}test('first', () => {});\ntest('leaves', () => process.exit(0));\ntest('false', () => expect(1).toBe(2));\n`;

/** A root holding `a` (fine), `b` (leaves) and `c` (never reached), each of the given type. */
async function app(suffix = '', files: Readonly<Record<string, string>> = {}): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'x-finished-'));
  roots.push(root);
  const at = (name: string): string => `apps/web/app/${name}${suffix}.test.ts`;
  const all = { [at('a')]: FINE, [at('b')]: LEAVES, [at('c')]: FINE, ...files };
  await Bun.write(join(root, 'package.json'), '{"name":"leaves"}\n');
  for (const [path, text] of Object.entries(all)) await Bun.write(join(root, path), text);
  return root;
}

/** Both readers: bun prints every file for a person, and for an agent only the red ones. */
const READERS = [
  ['a person', { CLAUDECODE: undefined, AGENT: undefined, REPL_ID: undefined }],
  ['an agent', { CLAUDECODE: '1' }],
] as const;

const theOne = (findings: readonly Finding[]): Finding => {
  expect(findings.map((finding) => finding.code)).toEqual(['X_TEST_FAILED']);
  return findings[0] as Finding;
};

/** Red, naming the file it stopped in and the one it never reached; never the file that ran. */
const expectNamed = (finding: Finding, suffix = ''): void => {
  expect(finding.cause).toContain('exited 0 before it finished');
  expect(finding.cause).toContain(`stopped in apps/web/app/b${suffix}.test.ts`);
  expect(finding.cause).toContain(`every file after it never ran: apps/web/app/c${suffix}.test.ts`);
  expect(finding.cause).not.toContain(`a${suffix}.test.ts`);
  expect(finding.fix).toContain(`--filter apps/web/app/b${suffix}.test.ts`);
};

describe.each(READERS)('process.exit(0) in one test, read by %s', (_reader, reader) => {
  // `0`: these runs are milliseconds, and never wait in the machine's queue of heavy ones.
  const env = { ...Bun.env, ...reader, ULTIMATE_HEAVY_MEMORY: '0' };
  /** What the child inherits is this process's environment, so the reader is laid over it. */
  const spawn: Runner = (command, options) =>
    exec(command, { ...options, env: { ...reader, ...options.env } });

  test('unit: the slice is red and names what never ran', async () => {
    const root = await app();
    const files = ['a', 'b', 'c'].map((name) => `apps/web/app/${name}.test.ts`);
    const outcome = await runCovered({ root, runner: spawn, files, workers: 1, env });
    expect(outcome.ok).toBe(false);
    expectNamed(theOne(outcome.findings));
  });

  test.each(['live', 'e2e'] as const)('%s: the serial suite is red the same way', async (type) => {
    const root = await app(`.${type}`);
    resetTestDiscovery();
    const outcome = await bareTestStep(type).run({ root, runner: spawn, env });
    expect(outcome.ok).toBe(false);
    expectNamed(theOne(outcome.findings), `.${type}`);
  });

  test('a parallel suite: bun calls it a crash, and the cause names the file', async () => {
    const root = await app();
    const files = ['a', 'b', 'c'].map((name) => ({
      path: `apps/web/app/${name}.test.ts`,
      bytes: 1,
    }));
    const run = { root, runner: spawn, files, workers: 2, type: 'contract', env } as const;
    const finding = theOne((await runParallel(run)).findings);
    expect(finding.cause).toContain('failing: apps/web/app/b.test.ts');
    expect(finding.fix).toContain('--filter apps/web/app/b.test.ts');
  });

  test('x test: the run is red, exit 1, and says the same', async () => {
    const root = await app();
    const files = ['a', 'b', 'c'].map((name) => ({
      path: `apps/web/app/${name}.test.ts`,
      bytes: 1,
    }));
    // One worker is one plain process; two or more, and bun itself reports the crash.
    const result = await runShards({ root, runner: spawn, files, workers: 1, type: 'unit', env });
    expect([result.ok, result.exitCode]).toEqual([false, 1]);
    expectNamed(theOne(result.steps?.flatMap((step) => [...step.findings]) ?? []));
  });
});

// The kit's own warnings (a mock left by another file, a page that threw) are printed by the test
// processes: each path that spawns them lifts every one onto its step, once.
describe('a warning a test process printed is the step’s', () => {
  const LEAKED = 'a mock left by a.test.ts answered — fix: restore it in afterEach';
  const warns = (lines: readonly string[]): string =>
    `${BUN}test('fine', () => {\n${lines.map((line) => `  process.stderr.write(${JSON.stringify(`x test warning: ${line}\n`)});`).join('\n')}\n});\n`;
  const kitApp = async (suffix = '') => {
    const at = (name: string): string => `apps/web/app/${name}${suffix}.test.ts`;
    const files = [at('a'), at('b')];
    const root = await app(suffix, {
      [at('a')]: warns([LEAKED]),
      [at('b')]: warns([LEAKED, 'only in b — fix: g']),
    });
    rmSync(join(root, at('c')));
    return { root, files, listed: files.map((path) => ({ path, bytes: 1 })) };
  };
  const env = { ...Bun.env, CLAUDECODE: '1', ULTIMATE_HEAVY_MEMORY: '0' };
  const BOTH = [LEAKED, 'only in b — fix: g'];

  test('unit, over two slices', async () => {
    const { root, files } = await kitApp();
    const run = { root, runner: exec, files, workers: 1, env };
    expect((await runCovered({ ...run, sliceFiles: 1 })).warnings).toEqual(BOTH);
  });

  test('a serial suite', async () => {
    const { root } = await kitApp('.live');
    resetTestDiscovery();
    const outcome = await bareTestStep('live').run({ root, runner: exec, env });
    expect([outcome.ok, outcome.warnings]).toEqual([true, BOTH]);
  });

  test('a parallel suite, over two workers', async () => {
    const { root, listed } = await kitApp();
    const run = { root, runner: exec, files: listed, workers: 2, type: 'contract', env } as const;
    expect([...((await runParallel(run)).warnings ?? [])].sort()).toEqual([...BOTH].sort());
  });

  test('x test', async () => {
    const { root, listed } = await kitApp();
    const result = await runShards({ root, runner: exec, files: listed, workers: 1, env });
    expect(result.steps?.map((step) => step.warnings)).toEqual([BOTH]);
  });
});

describe('a file bun never loaded', () => {
  const run = async (root: string, names: readonly string[]) =>
    runParallel({
      root,
      runner: exec,
      files: names.map((name) => ({ path: `apps/web/app/${name}.test.ts`, bytes: 1 })),
      workers: 1,
      type: 'contract',
      env: { ...Bun.env, CLAUDECODE: '1' },
    });

  test('gone since it was listed: red, by name', async () => {
    const outcome = await run(await app(), ['a', 'c', 'gone']);
    expect(outcome.ok).toBe(false);
    const finding = theOne(outcome.findings);
    expect(finding.cause).toContain('never ran: apps/web/app/gone.test.ts');
    expect(finding.cause).not.toContain('a.test.ts');
  });

  test('left out by the app’s own bunfig.toml: its choice, so a warning', async () => {
    const root = await app('', {
      'bunfig.toml': '[test]\npathIgnorePatterns = ["**/c.test.ts"]\n',
    });
    const outcome = await run(root, ['a', 'c']);
    expect(outcome.ok).toBe(true);
    expect(outcome.warnings?.join('\n')).toContain('apps/web/app/c.test.ts');
    expect(outcome.warnings?.join('\n')).toContain('pathIgnorePatterns');
    // Said once: a file bun was told to skip is not one that registers no test.
    expect(outcome.warnings).toHaveLength(1);
  });

  test('a suite that finished says nothing, a file with no test in it included', async () => {
    const root = await app('', { 'apps/web/app/empty.test.ts': 'export {};\n' });
    const outcome = await run(root, ['a', 'c', 'empty']);
    expect([outcome.ok, outcome.findings]).toEqual([true, []]);
    expect((await run(await app(), ['a', 'c'])).warnings).toBeUndefined();
  });
});

test('a red run is its own finding: nothing is added over a non-zero exit', async () => {
  const result: ExecResult = {
    command: [],
    code: 1,
    ok: false,
    stdout: '',
    stderr: 'SyntaxError',
    durationMs: 1,
  };
  const processes = [{ result, files: ['a.test.ts'] }];
  const verdict = await judgeFinished({ root: '/', processes, plan: { workers: 1, type: 'unit' } });
  expect(verdict.findings).toEqual([]);
});
