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
import { isFocused } from './test-silent';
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
  unit: (shape: Shape) =>
    runCovered({ root, runner: runnerOf(shape), files, workers: 1, env: envOf(shape) }),
  contract: (shape: Shape) =>
    runParallel({
      root,
      runner: runnerOf(shape),
      files: files.map((path) => ({ path, bytes: 1 })),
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
  test('stays green and names each, never the file whose tests only skipped', async () => {
    for (const [path, text] of Object.entries(FILES)) await Bun.write(join(root, path), text);
    const outcome = await run[type](shape);
    expect([outcome.ok, outcome.findings]).toEqual([true, []]);
    expect(outcome.warnings).toEqual([
      expect.stringContaining('.only in apps/web/app/only.test.ts:'),
      expect.stringContaining('no test registered by apps/web/app/empty.test.ts:'),
    ]);
  });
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
