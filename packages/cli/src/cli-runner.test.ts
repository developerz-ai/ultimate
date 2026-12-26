// How a reader runs this CLI: `bunx x` where it resolves to ours, the full path everywhere else.
// Every command this package prints is spelled by it, and the last block is what holds that.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a temp tree per test; Bun ships no mkdtemp.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { stripComments } from '@ultimat3/core';
import { CLI_COMMAND_ENV, cliRunner } from './cli-runner';
import { LINKED_RUNNER } from './output-findings';
import { quoteArg } from './shell-quote';
import { eachSourceFile, isTest } from './source-files';

const REPO = join(import.meta.dir, '../../..');
const BY_PATH = `bun ${quoteArg(join(import.meta.dir, 'bin.ts'))}`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'x-runner-'));
  dirs.push(dir);
  return dir;
};

/** An install that links an `x`: this framework's, or another package's of the same name. */
async function link(dir: string, from: '@ultimat3/cli' | 'x'): Promise<void> {
  await Bun.write(join(dir, 'node_modules', from, 'package.json'), '{}');
  await Bun.write(join(dir, 'node_modules', '.bin', 'x'), '');
}

describe('cliRunner', () => {
  test('is bunx x at an install that links this CLI, and in any directory below it', async () => {
    const root = scratch();
    await link(root, '@ultimat3/cli');
    const below = join(root, 'apps', 'web');
    mkdirSync(below, { recursive: true });
    expect([cliRunner(root, {}), cliRunner(below, {})]).toEqual([LINKED_RUNNER, LINKED_RUNNER]);
  });

  test('is the full path where nothing links x: there npm answers bunx x', () => {
    expect(cliRunner(scratch(), {})).toBe(BY_PATH);
  });

  // `bunx` takes the nearest one, whatever a directory further up holds.
  test('is the full path where the nearest x is another package’s', async () => {
    const root = scratch();
    await link(root, '@ultimat3/cli');
    await link(join(root, 'vendor'), 'x');
    expect(cliRunner(join(root, 'vendor'), {})).toBe(BY_PATH);
  });

  test('is a wrapper’s own name where it gives one, on one line', async () => {
    const root = scratch();
    await link(root, '@ultimat3/cli');
    expect(cliRunner(root, { [CLI_COMMAND_ENV]: ' ./tools/x ' })).toBe('./tools/x');
    expect(cliRunner(root, { [CLI_COMMAND_ENV]: 'x\nrm -rf .' })).not.toContain('\n');
    expect(cliRunner(root, { [CLI_COMMAND_ENV]: ' ' })).toBe(LINKED_RUNNER);
  });
});

/**
 * A package runner and what it is handed. `bunx x`, `bunx biome` and `bunx tsc` are three packages
 * by strangers wherever no install links the tool, so a name npm resolves has to be scoped, or ours.
 */
const NEXT = /['"`]?,?\s+['"`]?/.source;
const NAME = /[^\s'"`,;)\]-][^\s'"`,;)\]]*/.source;
const RUN = new RegExp(
  `\\b(?:bunx|npx|bun${NEXT}x|npm${NEXT}exec)(?:${NEXT}--?[\\w-]+)*${NEXT}(${NAME})`,
  'g',
);
const OURS = /^(?:@[\w-]+\/|create-ultimate$)/;

/** Text these write INTO an app, where `bun install` has linked all three. */
const WRITTEN_INTO_APPS = /^packages\/cli\/src\/(?:templates|codemods|kit)\//;

/** `<file> <what is run>` of each that is no line printed for its reader's own shell. */
const NOT_PASTED: ReadonlySet<string> = new Set([
  // The one place that knows the spelling.
  'packages/cli/src/output-findings.ts x',
  // Raised in an app's own test process: what loaded it is the install that links `x`.
  'packages/entity/src/memory-unique.ts x',
  // Quoted, as the body of an app's own script.
  'packages/cli/src/superseded-hand-rolled.ts x',
]);

// Bun prints this guidance outside CLI rendering, in an installed app whose install links `x`.
const BUN_E2E_GUIDANCE = "'bunx x test e2e --filter <file>'";

describe('every command a package prints', () => {
  test.each([
    ['fix: `bunx --bun x verify`', ['x']],
    ["[...['bunx', 'x', ...argv, '--json'].map(quoteArg)]", ['x']],
    ["export const ARGV = [\n  'bunx',\n  'biome',\n  'check',\n]", ['biome']],
    ["['bun', 'x', 'tsc', '-b']", ['tsc']],
    ["['bunx', '--no-install'] as const", []],
    ['bunx @biomejs/biome check .', ['@biomejs/biome']],
  ])('is read as a line and as an argv: %s', (source, names) => {
    expect([...source.matchAll(RUN)].map((match) => match[1] ?? '')).toEqual(names);
  });

  test('names no package a stranger could own: write x …, which its reader’s runner replaces', async () => {
    const found: string[] = [];
    let e2eGuidance = 0;
    for await (const path of eachSourceFile(REPO)) {
      if (!path.startsWith('packages/') || isTest(path) || WRITTEN_INTO_APPS.test(path)) continue;
      const source = await Bun.file(join(REPO, path)).text();
      // Most files name no runner at all, and stripping the comments is what costs.
      if (source.search(RUN) === -1) continue;
      const code = stripComments(source);
      for (const match of code.matchAll(RUN)) {
        const name = match[1] ?? '';
        if (
          path === 'packages/testing/src/e2e-named-files.ts' &&
          name === 'x' &&
          code.startsWith(BUN_E2E_GUIDANCE, match.index - 1)
        ) {
          e2eGuidance++;
        } else if (!OURS.test(name)) {
          found.push(`${path} ${name}`);
        }
      }
    }
    expect(e2eGuidance).toBe(1);
    expect([...new Set(found)].sort()).toEqual([...NOT_PASTED].sort());
  }, 30_000);
});
