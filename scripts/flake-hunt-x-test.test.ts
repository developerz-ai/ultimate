// `flake-hunt-x-test.ts`: every `bun test` of one `x test` writes a report of its own, and nothing else
// it spawns is changed. The real chain is here too: a red test whose console is unreadable to an
// issue, for a neighbour printed an open credential, is quoted from the report Bun wrote.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import type { ExecResult, Runner } from '../packages/cli/src/exec';
import { tempTree } from '../packages/testing/src/temp-tree';
import { readReports } from './flake-hunt-reports';
import { reporting } from './flake-hunt-x-test';
import { run } from './lib/run';

const done: ExecResult = {
  command: [],
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 1,
};

describe('unit · flake-hunt · a report for every process', () => {
  test('the next file for each `bun test`, in front of the files; any other command as it came', async () => {
    const asked: string[] = [];
    const inner: Runner = async (command) => {
      asked.push(command.join(' '));
      return done;
    };
    const runner = reporting('/r', inner);
    await runner(['bun', 'test', '--parallel=2', './a.test.ts'], { cwd: '.' });
    await runner(['git', 'status'], { cwd: '.' });
    await runner(['bun', 'test', './b.test.ts'], { cwd: '.' });
    const flags = '--reporter=junit --reporter-junit-suites=flat';
    expect(asked).toEqual([
      `bun test ${flags} --reporter-outfile=/r/1.xml --parallel=2 ./a.test.ts`,
      'git status',
      `bun test ${flags} --reporter-outfile=/r/2.xml ./b.test.ts`,
    ]);
  });

  test('bun writes what the reader reads: who failed and why, who passed, who was skipped', async () => {
    await using tree = tempTree('ultimate-flake-report-');
    const root = tree.path;
    await Bun.write(
      join(root, 'a.test.ts'),
      `import { expect, test } from 'bun:test';
       console.log("token = 'left-open-synthetic");
       test('passes', () => {});
       test.skip('skipped', () => {});
       test('adds', () => expect(1).toBe(2));`,
    );
    const runner = reporting(root, async (command, { cwd }) => {
      const ran = await run(command, { cwd, env: { PATH: Bun.env['PATH'] }, timeoutMs: 30_000 });
      return { ...done, code: ran.code ?? 1, ok: ran.ok, stdout: ran.output };
    });
    expect((await runner(['bun', 'test', './a.test.ts'], { cwd: root })).ok).toBe(false);
    const reports = await readReports(root);
    expect(reports.failures).toEqual([
      { file: 'a.test.ts', test: 'adds', excerpt: expect.stringContaining('Expected: 2') },
    ]);
    expect(reports.passed).toEqual([{ file: 'a.test.ts', tests: ['passes'] }]);
    expect(reports.tells('a.test.ts', 'skipped')).toBe(true);
  }, 40_000);
});
