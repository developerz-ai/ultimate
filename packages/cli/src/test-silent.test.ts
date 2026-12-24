// The green runs that checked less than they look: one focused test hiding a failing sibling, and a
// file that registers no test. Real `bun test` processes, in both shapes the gate spawns.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { runShards } from './test-shards';
import { emptyFiles, isFocused } from './test-silent';
import { runCovered } from './verify-coverage-run';
import { runParallel } from './verify-test-run';

const root = mkdtempSync(join(tmpdir(), 'x-silent-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const BUN = "import { expect, test } from 'bun:test';\n";
const FILES = {
  'apps/web/app/fine.test.ts': `${BUN}test('fine', () => {});\ntest.skip('later', () => {});\n`,
  // Bun refuses `.only` under CI, so the run below is a developer's.
  'apps/web/app/only.test.ts': `${BUN}test.only('one', () => {});\ntest('false', () => expect(1).toBe(2));\n`,
  'apps/web/app/empty.test.ts': 'export const helper = 1;\n',
  'apps/web/app/skipped.test.ts': `${BUN}test.skip('waits', () => {});\n`,
  // A live suite with no service: bun runs the body, which returns, and prints nothing of it.
  'apps/web/app/whole.test.ts': `import { describe, test } from 'bun:test';\nconst url = process.env['X_SILENT_URL'];\ndescribe.skipIf(url === undefined)('live', () => {\n  if (url === undefined) return;\n  test('dials', () => {});\n});\n`,
};
const files = Object.keys(FILES);
/** A developer's shell: bun takes `CI` and `GITHUB_ACTIONS` alike for a CI, and refuses `.only`. */
const HERE = { CI: undefined, GITHUB_ACTIONS: undefined };
/** What a green run is printed as: `FORCE_COLOR` is a developer's own terminal, piped. */
const SHAPES = { bare: { FORCE_COLOR: undefined }, coloured: { FORCE_COLOR: '1' } } as const;
type Shape = keyof typeof SHAPES;

const envOf = (shape: Shape) => ({ ...Bun.env, ...HERE, ...SHAPES[shape], CLAUDECODE: '1' });
const runnerOf =
  (shape: Shape): typeof exec =>
  (command, options) =>
    exec(command, { ...options, env: { ...HERE, ...SHAPES[shape], ...options.env } });

const run = {
  unit: (shape: Shape, handed = files) =>
    runCovered({ root, runner: runnerOf(shape), files: handed, workers: 1, env: envOf(shape) }),
  contract: (shape: Shape, handed = files) =>
    runParallel({
      root,
      runner: runnerOf(shape),
      files: handed.map((path) => ({ path, bytes: 1 })),
      workers: 2,
      type: 'contract',
      env: envOf(shape),
    }),
};

describe.each([
  ['unit', 'bare'],
  ['unit', 'coloured'],
  ['contract', 'bare'],
  ['contract', 'coloured'],
] as const)('%s, %s, over a focused file and an empty one', (type, shape) => {
  test('is red and names each, never the file whose tests only skipped', async () => {
    for (const [path, text] of Object.entries(FILES)) await Bun.write(join(root, path), text);
    const outcome = await run[type](shape);
    expect(outcome.ok).toBe(false);
    expect(outcome.findings.map((finding) => finding.cause)).toEqual([
      expect.stringContaining('.only in apps/web/app/only.test.ts:'),
      expect.stringContaining('no test registered by apps/web/app/empty.test.ts:'),
    ]);
    expect(outcome.warnings).toEqual([
      expect.stringContaining('every test in apps/web/app/whole.test.ts skipped:'),
    ]);
  });
});

// `--parallel` prints no header at all then: only bun's closing `Ran 0 tests` says it.
test.each([
  ['unit', 'bare'],
  ['contract', 'bare'],
  ['contract', 'coloured'],
] as const)('%s, %s, over files that are all empty: each is named', async (type, shape) => {
  const empty = ['apps/web/app/a.test.ts', 'apps/web/app/b.test.ts'];
  for (const path of empty) await Bun.write(join(root, path), 'export const helper = 1;\n');
  const outcome = await run[type](shape, empty);
  expect(outcome.ok).toBe(false);
  expect(outcome.findings.map((finding) => finding.cause)).toEqual([
    expect.stringContaining(`no test registered by ${empty.join(', ')}:`),
  ]);
});

// Its service is what it waits for: an app with none configured has a green gate, and is told.
test.each(['unit', 'contract'] as const)(
  '%s, over a live suite with no service: green',
  async (type) => {
    const whole = 'apps/web/app/whole.test.ts';
    await Bun.write(join(root, whole), FILES[whole]);
    const outcome = await run[type]('bare', [whole]);
    expect([outcome.ok, outcome.findings]).toEqual([true, []]);
    expect(outcome.warnings).toEqual([expect.stringContaining(`x test --filter ${whole}`)]);
    // What a `skipCeiling` reads: bun itself counts no skip here.
    expect(outcome.tests).toEqual({ ran: 0, skipped: 1 });
  },
);

test('x test over that suite alone checked nothing, and says so as over any skipped one', async () => {
  const whole = 'apps/web/app/whole.test.ts';
  await Bun.write(join(root, whole), FILES[whole]);
  const files = [{ path: whole, bytes: 1 }];
  const env = envOf('bare');
  const result = await runShards({ root, runner: runnerOf('bare'), files, workers: 1, env });
  expect(result.ok).toBe(false);
  const causes = result.steps?.flatMap((step) => (step.findings ?? []).map((one) => one.cause));
  expect(causes).toEqual([expect.stringContaining('executed 0 of 1 test(s)')]);
});

test('output naming no file is evidence of an empty one only when bun counted no test', () => {
  const emptyIn = (stdout: string) =>
    emptyFiles({
      files: ['a.test.ts'],
      result: { command: [], code: 0, ok: true, stdout, stderr: '', durationMs: 0 },
    });
  expect(emptyIn('.\n\n1 pass\n0 fail\nRan 1 test across 1 file. [4.00ms]\n')).toEqual([]);
  // `-t` over a file whose tests all have another name: bun counts them as skipped, not as none.
  expect(emptyIn('error: regex "no" matched 0 tests. Searched 1 file (skipping 1 test)\n')).toEqual(
    [],
  );
  // A nested run's own closing line, printed by a test of this one: the last line is bun's.
  const nested = 'Ran 0 tests across 1 file. [1.00ms]\n';
  expect(emptyIn(`${nested}.\nRan 1 test across 1 file. [4.00ms]\n`)).toEqual([]);
  expect(emptyIn(nested)).toEqual(['a.test.ts']);
});

test('focus is read from code: every spelling of it, never a comment, a string or another object', () => {
  const focused = [
    "test.only('a', fn)",
    "describe.only('a', fn)",
    "it.concurrent.only('a', fn)",
    "liveTest.only('a', fn)",
    "test.only.each([1])('a', fn)",
  ];
  const plain = [
    "// test.only('a', fn)",
    'const text = "test.only(1)";',
    "const line = `test.only('a')`;",
    'flags.only(1)',
    'my.test.only(1)',
    'readOnly(1)',
  ];
  expect(focused.filter((source) => !isFocused(source))).toEqual([]);
  expect(plain.filter(isFocused)).toEqual([]);
});
