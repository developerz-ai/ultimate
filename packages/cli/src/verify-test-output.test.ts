// What a red suite's output loses before it reaches a reader, and what it never loses: the caret
// Bun prints at a bundle's generated column goes, the assertion and its diff stay byte for byte.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec, execOutput } from './exec';
import { failingFiles } from './test-verdict';
import {
  everyFileEnv,
  failuresOnly,
  forReader,
  LINE_CHARS,
  readableTestOutput,
} from './verify-test-output';

// As Bun 1.5 printed it for a source-mapped island bundle: short original lines, and the caret at
// column 60,113 of the generated one.
const FRAME = [
  'apps/web/app/ticket/board.island.test.ts:',
  '2958 |   let n = t.sync ?? Tn();',
  '2959 |     throw new Xe({ hook: e });',
];
const REPORT = [
  'UltimateError: X_SYNC_UNCONFIGURED: sync unconfigured',
  '- Expected  - 1',
  '+ Received  + 1',
  '(fail) the board > shows its rows [12.00ms]',
];

describe('readableTestOutput', () => {
  test('a caret past every column Bun shows is dropped, the rest kept as printed', () => {
    const caret = `${' '.repeat(60_119)}^`;
    const cut = readableTestOutput([...FRAME, caret, ...REPORT].join('\n'));
    expect(cut).toBe([...FRAME, ...REPORT].join('\n'));
    expect(failingFiles(cut, [FRAME[0]?.slice(0, -1) ?? ''])).toHaveLength(1);
  });

  test('a caret under the line it points into is a diagnostic, and stays', () => {
    const output = [...FRAME, `${' '.repeat(20)}^`, ...REPORT].join('\n');
    expect(readableTestOutput(output)).toBe(output);
  });

  test('any other overlong line keeps its start, its end and the count it lost', () => {
    const line = `+ Received: "${'<li>row</li>'.repeat(5_000)}" END`;
    const cut = readableTestOutput(`a\n${line}\nb`);
    const [before, kept = '', after] = cut.split('\n');
    expect([before, after]).toEqual(['a', 'b']);
    expect(kept.length).toBeLessThan(LINE_CHARS + 40);
    expect(kept).toStartWith('+ Received: "<li>row</li>');
    expect(kept).toEndWith('" END');
    const lost = Number(/…\[(\d+)\]…/.exec(kept)?.[1]);
    expect(kept.length - `…[${lost}]…`.length + lost).toBe(line.length);
  });

  test('a line of exactly the limit is not cut', () => {
    const line = 'x'.repeat(LINE_CHARS);
    expect(readableTestOutput(line)).toBe(line);
  });
});

describe('forReader', () => {
  const FILES = {
    'pass.test.ts': "test('a', () => {});\ntest.skip('b', () => {});\ntest.todo('c');",
    'log.test.ts': "test('says', () => console.log('from a passing test'));",
    'fail.test.ts': "test('ok', () => {});\ntest('red', () => expect(1).toBe(2));",
  };

  // Bun is the reference: what an agent is shown must be what bun itself would have shown it.
  test('an agent reads what bun prints for one, a person every file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'x-reader-'));
    try {
      for (const [name, body] of Object.entries(FILES)) {
        await Bun.write(join(root, name), `import { expect, test } from 'bun:test';\n${body}\n`);
      }
      const printed = async (reader: Record<string, string | undefined>): Promise<string> => {
        const none = { CLAUDECODE: undefined, AGENT: undefined, REPL_ID: undefined };
        const files = Object.keys(FILES).map((name) => `./${name}`);
        const env = { ...none, GITHUB_ACTIONS: undefined, FORCE_COLOR: undefined, ...reader };
        return execOutput(await exec(['bun', 'test', ...files], { cwd: root, env }));
      };
      // Durations differ from run to run; blank lines are layout.
      const lines = (text: string): readonly string[] =>
        text.split('\n').flatMap((line) => {
          const plain = line.replace(/ \[[\d.]+m?s\]/, '').trimEnd();
          return plain === '' ? [] : [plain];
        });
      const every = await printed({});
      expect(every).toContain('(pass) a');
      const agent = lines(forReader(every, { CLAUDECODE: '1' }));
      expect(agent).toContain('from a passing test');
      // The header bun puts over that line is on stderr, the line itself on stdout: joined, the two
      // are apart, and a header over nothing goes.
      const own = lines(await printed({ CLAUDECODE: '1' }));
      expect(agent).toEqual(own.filter((line) => line !== 'log.test.ts:'));
      expect(forReader(every, {})).toBe(every);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('who is an agent is bun’s own reading of the three variables', () => {
    const agents = [
      { CLAUDECODE: '1' },
      { CLAUDECODE: 'true' },
      { REPL_ID: 'abc' },
      { AGENT: '1' },
    ];
    const people = [{}, { CLAUDECODE: '0' }, { AGENT: 'true' }, { CLAUDECODE: undefined }];
    expect(agents.map(failuresOnly)).toEqual(agents.map(() => true));
    expect(people.map(failuresOnly)).toEqual(people.map(() => false));
    expect(everyFileEnv({ CLAUDECODE: '1', PATH: '/bin' })).toStrictEqual({
      CLAUDECODE: undefined,
      ULTIMATE_TEST_COUNTED: '1',
    });
  });
});
