// `bun test` prints one run four ways: bare, grouped on GitHub Actions, coloured under
// `FORCE_COLOR`, and both. Every CI is one of the last three, and a reader that knew the first named
// no failing file there and took a coloured green run for one that never finished. Real processes,
// so a Bun that changes a shape is caught here.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { headerPath, plainBunOutput, testFileHeader } from './bun-output';
import { execOutput } from './exec';
import { hasBunSummary } from './mcp-test-output';
import { testRunOf } from './mcp-test-run';
import { countsOf } from './test-counts';
import { emptyFiles } from './test-silent';
import { failingFiles, fileSections } from './test-verdict';
import { testFailures } from './verify-failed-runs';
import { forReader } from './verify-test-output';

const BUN = "import { expect, test } from 'bun:test';\n";
const FILES = {
  'fine.test.ts': `${BUN}test('fine', () => {});\n`,
  'red.test.ts': `${BUN}test('red', () => expect(1).toBe(2));\n`,
  'load.test.ts': `${BUN}throw new Error('at load');\n`,
  'skips.test.ts': `${BUN}test.skip('s', () => {});\ntest.todo('later');\n`,
  'empty.test.ts': 'export {};\n',
  'leaves.test.ts': `${BUN}test('first', () => {});\ntest('leaves', () => process.exit(0));\n`,
};
type Name = keyof typeof FILES;

const tree = tempTree('bun-output-');
afterAll(() => tree.dispose());
const written = Promise.all(
  Object.entries(FILES).map(([name, text]) => Bun.write(join(tree.path, name), text)),
);

const BARE = {
  CLAUDECODE: undefined,
  AGENT: undefined,
  REPL_ID: undefined,
  GITHUB_ACTIONS: undefined,
  FORCE_COLOR: undefined,
};

describe.each([
  ['bare', {}],
  ['on GitHub Actions', { GITHUB_ACTIONS: 'true' }],
  ['coloured', { FORCE_COLOR: '1' }],
  ['coloured on GitHub Actions', { GITHUB_ACTIONS: 'true', FORCE_COLOR: '1' }],
] as const)('bun test, %s', (_mode, mode) => {
  const run = async (names: readonly Name[], flags: readonly string[] = []) => {
    await written;
    const files = names.map((name) => `./${name}`);
    const child = tree.spawn([process.execPath, 'test', ...flags, ...files], {
      env: { ...BARE, ...mode },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const result = { command: [], code, ok: code === 0, stdout, stderr, durationMs: 1 };
    return { result, files, output: execOutput(result) };
  };

  test('a green run finished, and is counted', async () => {
    const { result, output } = await run(['fine.test.ts', 'skips.test.ts']);
    expect(hasBunSummary(output)).toBe(true);
    expect(countsOf([result])).toEqual({ ran: 1, skipped: 2 });
  });

  test('each file has its section, and the red ones are named', async () => {
    const all = ['fine', 'red', 'load', 'skips', 'empty'].map((name) => `${name}.test.ts` as Name);
    const { result, files, output } = await run(all);
    expect([...fileSections(output, files).keys()].sort()).toEqual([...all].sort());
    expect(failingFiles(output, files)).toEqual(['red.test.ts', 'load.test.ts']);
    expect(emptyFiles({ result, files })).toEqual(['empty.test.ts', 'load.test.ts']);
    expect(testRunOf(result).failures.map((one) => one.test)).toContain('red');
  });

  test('a failing test is tallied under its file', async () => {
    const { output } = await run(['fine.test.ts', 'red.test.ts']);
    const failures = testFailures();
    failures.scan(output);
    expect(failures.read()).toMatchObject({ count: 1, files: ['red.test.ts'] });
    expect(failures.read().lines[0]).toStartWith('(fail) red');
  });

  test('a run cut short has no summary, and the file it stopped in is the last one named', async () => {
    const { files, output } = await run(['fine.test.ts', 'leaves.test.ts', 'red.test.ts']);
    expect(hasBunSummary(output)).toBe(false);
    expect([...fileSections(output, files).keys()]).toEqual(['fine.test.ts', 'leaves.test.ts']);
  });

  test('a worker that left is a failure of its file, never a test', async () => {
    const { files, output } = await run(['fine.test.ts', 'leaves.test.ts'], ['--parallel=2']);
    expect(failingFiles(output, files)).toEqual(['leaves.test.ts']);
    expect(plainBunOutput(output)).toContain('✗ leaves.test.ts (worker crashed: exit code 0)');
  });

  test('a file run twice keeps one section', async () => {
    const { files, output } = await run(['red.test.ts'], ['--rerun-each=2']);
    expect([...fileSections(output, files).keys()]).toEqual(['red.test.ts']);
  });

  test('for an agent: the red file alone, its group closed, no line of a passing one', async () => {
    const { output } = await run(['fine.test.ts', 'skips.test.ts', 'red.test.ts']);
    const read = plainBunOutput(forReader(output, { AGENT: '1' }));
    expect(read).toContain('red.test.ts:');
    expect(read).toContain('(fail) red');
    expect(read).not.toMatch(/fine|skips|\(pass\)|\(skip\)|\(todo\)/);
    const count = (mark: string): number => read.split(mark).length - 1;
    expect(count('::endgroup::')).toBe(count('::group::'));
    expect(count('::group::')).toBe('GITHUB_ACTIONS' in mode ? 1 : 0);
  });
});

describe('a line that only looks like bun’s', () => {
  test('a mark a test printed itself is text, coloured or not', () => {
    const own = '✓ migrated 3 rows\n\u001b[32m✓ done\u001b[39m\n';
    expect(plainBunOutput(own)).toBe('✓ migrated 3 rows\n✓ done\n');
  });

  test('output with no escape in it comes back as it is', () => {
    const text = 'a.test.ts:\n(pass) a\n';
    expect(plainBunOutput(text)).toBe(text);
  });

  test('a header names its path; only a test file’s is one without a list to check it against', () => {
    expect(headerPath('::group::apps/web/app/a.test.ts: (run #2)')).toBe('apps/web/app/a.test.ts');
    expect(testFileHeader('::group::apps/web/app/a.test.ts:')).toBe('apps/web/app/a.test.ts');
    expect(testFileHeader('seeding the database:')).toBeUndefined();
    expect(headerPath('::endgroup::')).toBeUndefined();
  });
});
