// `flake-hunt-round.ts` over an injected runner: the argv one round spawns (the suite, shuffled by
// the recorded seed), the failures read out of a red `x test` document, the rerun line built from
// the document's own `reproduce`, and a document that never parsed refused as unreadable.

import { describe, expect, test } from 'bun:test';
import { huntRound, isSeed, randomSeed, rerunCommand, roundFrom } from './flake-hunt-round';
import type { RunResult } from './lib/run';

const result = (output: string, code = 1): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 1,
  timedOut: false,
});

const RED = JSON.stringify({
  ok: false,
  command: 'test',
  steps: [
    {
      name: 'unit · 4 worker(s)',
      ok: false,
      findings: [{ code: 'X_TEST_FAILED', cause: 'unit run exited 1', fix: 'x test unit' }],
      output: 'packages/core/src/a.test.ts:\nExpected: 1\n(fail) a > adds [2.00ms]',
    },
  ],
  data: { reproduce: 'x test unit --workers 4 --isolate -- --randomize --seed=77', ok: false },
});

describe('unit · flake-hunt · one round', () => {
  test('spawns x test for the suite with the seed handed to bun --randomize', async () => {
    const asked: (readonly string[])[] = [];
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      asked.push(command);
      return result('{"ok":true,"command":"test","data":{"ok":true}}', 0);
    };
    const doc = await huntRound({ root: '.', suite: 'live', seed: 77, round: 2, runner });
    expect(asked).toEqual([
      [
        'bun',
        'run',
        'packages/cli/src/bin.ts',
        'test',
        'live',
        '--json',
        '--',
        '--randomize',
        '--seed=77',
      ],
    ]);
    expect(doc).toMatchObject({ suite: 'live', seed: 77, round: 2, ok: true, failures: [] });
  });

  test("a red document names each failing test and keeps x's own reproduce line", async () => {
    const doc = await huntRound({
      root: '.',
      suite: 'unit',
      seed: 77,
      round: 1,
      runner: async () => result(RED),
    });
    expect(doc.ok).toBe(false);
    expect(doc.failures.map(({ file, test }) => `${file} > ${test}`)).toEqual([
      'packages/core/src/a.test.ts > a > adds',
    ]);
    expect(doc.rerun).toBe('bun run x -- test unit --workers 4 --isolate -- --randomize --seed=77');
    expect(doc.findings.map((one) => one.code)).toEqual(['X_TEST_FAILED']);
  });

  test('output that holds no document is unreadable, never a green round', async () => {
    const doc = await huntRound({
      root: '.',
      suite: 'unit',
      seed: 5,
      round: 1,
      runner: async () => result('segmentation fault', 139),
    });
    expect(doc.ok).toBe(false);
    expect(doc.findings.map((one) => one.code)).toEqual(['X_FLAKE_HUNT_UNREADABLE']);
    expect(doc.tail).toContain('segmentation fault');
  });

  test('a credential the run printed is in nothing the round hands on: an issue quotes it', async () => {
    const url = 'postgres://app:hunter2-long@db.test/a';
    const step = {
      name: 'live',
      ok: false,
      findings: [
        { code: 'X_TEST_FAILED', cause: `no answer from ${url}`, fix: 'API_TOKEN=hunter2-long x' },
      ],
      output: `packages/core/src/a.test.ts:\nAPI_TOKEN=hunter2-long\n(fail) a > asks ${url} [2.00ms]`,
    };
    const red = JSON.stringify({ ok: false, command: 'test', steps: [step] });
    // As the end of a run that printed no document, and inside of the document of one that did.
    for (const output of [`dialing ${url}\nsegmentation fault`, `dialing ${url}\n${red}`]) {
      const runner = async (): Promise<RunResult> => result(output);
      const doc = await huntRound({ root: '.', suite: 'live', seed: 5, round: 1, runner });
      expect(JSON.stringify(doc)).not.toContain('hunter2-long');
      expect(doc.tail).toContain('db.test/a');
    }
  });

  test('a document that says ok over a non-zero exit is still red', async () => {
    const doc = await huntRound({
      root: '.',
      suite: 'unit',
      seed: 5,
      round: 1,
      runner: async () => result('{"ok":true,"command":"test"}', 1),
    });
    expect(doc.ok).toBe(false);
  });
});

describe('unit · flake-hunt · a round that got to its end', () => {
  // As `x test --json` answers a red run of three files, a worker killed or not (Bun 1.5).
  const red = (closing: string, over: object = {}, files: unknown = 3): string =>
    JSON.stringify({
      ok: false,
      command: 'test',
      steps: [
        { name: 'unit', ok: false, output: `a.test.ts:\n(fail) a [1ms]\n\n${closing}`, ...over },
      ],
      data: { files, reproduce: 'x test unit' },
    });
  const complete = async (output: string, code = 1): Promise<boolean> =>
    (
      await huntRound({
        root: '.',
        suite: 'unit',
        seed: 5,
        round: 1,
        runner: async () => result(output, code),
      })
    ).complete;

  test('a green round, and a red one whose processes closed over every file', async () => {
    expect(await complete('{"ok":true,"command":"test"}', 0)).toBe(true);
    expect(await complete(red('Ran 3 tests across 3 files. [22.00ms]'))).toBe(true);
    const batches = 'Ran 2 tests across 2 files. [1ms]\nbun test v1.5.0\nRan 1 test across 1 file.';
    expect(await complete(red(batches))).toBe(true);
  });

  test.each([
    ['a batch died before its last line', red('Ran 2 tests across 2 files.')],
    ['no process closed', red('')],
    ['x test says a file never ran', red('Ran 3 tests across 3 files.', { neverRan: 1 })],
    [
      'a worker died in a file',
      red('✗ c.test.ts (worker crashed: SIGKILL)\nRan 3 tests across 3 files.'),
    ],
    ['the document names no file count', red('Ran 3 tests across 3 files.', {}, null)],
    ['there is no document', 'segmentation fault'],
  ])('%s: it proves nothing', async (_why, output) => {
    expect(await complete(output)).toBe(false);
  });

  test('what a round wrote is read back as it was', async () => {
    const runner = async () => result(red('Ran 3 tests across 3 files.'), 1);
    const doc = await huntRound({ root: '.', suite: 'unit', seed: 5, round: 1, runner });
    expect(doc.failures).toHaveLength(1);
    expect(roundFrom(JSON.stringify({ data: doc }))).toEqual(doc);
  });

  // `close` and `file` read each of these fields: a document without one crashed them.
  test.each([
    ['another suite', { suite: 'e2e' }],
    ['no round', { round: undefined }],
    ['a failure that is none', { failures: [null] }],
    ['a failure with no name', { failures: [{ file: 'a.test.ts', excerpt: '' }] }],
    ['no findings', { findings: undefined }],
    ['no rerun line', { rerun: undefined }],
  ])('%s: it is no round document', (_why, over) => {
    const empty = { failures: [], findings: [], rerun: '', tail: '' };
    const data = { suite: 'unit', seed: 5, round: 1, ok: true, complete: true, ...empty };
    expect(roundFrom(JSON.stringify({ data }))).toBeDefined();
    expect(roundFrom(JSON.stringify({ data: { ...data, ...over } }))).toBeUndefined();
    expect(roundFrom('not a document')).toBeUndefined();
  });
});

describe('unit · flake-hunt · the rerun line and the seed', () => {
  test('a live rerun loads the test services first; no reproduce falls back to the seed', () => {
    expect(rerunCommand('live', 9, undefined)).toBe(
      'set -a; . docker/test-services.env; set +a; bun run x -- test live -- --randomize --seed=9',
    );
  });

  test('a seed is a whole number bun can take; anything else is not one', () => {
    expect(isSeed(1)).toBe(true);
    expect(isSeed(4_294_967_295)).toBe(true);
    expect(isSeed(0)).toBe(false);
    expect(isSeed(4_294_967_296)).toBe(false);
    expect(isSeed(1.5)).toBe(false);
  });
});

describe('unit · flake-hunt · a fresh seed', () => {
  test('a zero draw is redrawn, never folded in: every seed is a non-zero u32, unbiased', () => {
    const draws = [0, 0, 4_294_967_295];
    expect(randomSeed(() => draws.shift() ?? 1)).toBe(4_294_967_295);
    expect(randomSeed(() => 1)).toBe(1);
    expect(isSeed(randomSeed())).toBe(true);
  });
});
