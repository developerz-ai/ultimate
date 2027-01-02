// `flake-hunt-round.ts` over an injected runner: the argv one round spawns (the suite, shuffled by
// the recorded seed), the failures read out of a red `x test` document, the rerun line built from
// the document's own `reproduce`, and a document that never parsed refused as unreadable.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { huntRound, isSeed, randomSeed, rerunCommand } from './flake-hunt-round';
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
        'scripts/flake-hunt-x-test.ts',
        expect.stringContaining('ultimate-flake-hunt-'),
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

  // 2026-12-29: 35 of 55 issues said nothing but `[redacted]`. One test had printed a name of a secret
  // and a quote it left open, and by the rule for a whole output all that follows is then withheld.
  test('each failure is quoted from its own report, whatever the rest of the run printed', async () => {
    const printed = [
      'packages/a.test.ts:',
      `(pass) reads token = 'abc`,
      'packages/b.test.ts:',
      ...Array.from({ length: 14 }, (_, at) => `::error title=b::annotation ${String(at)}`),
      '(fail) b > adds [1.00ms]',
      'Expected: 2',
      '(fail) b > lost with its process [1.00ms]',
    ].join('\n');
    const report = (cases: string) =>
      `<testsuites><testsuite name="f">${cases}</testsuite></testsuites>`;
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      const dir = command[3] ?? '';
      const failure = (said: string) => `<failure type="E" message="m">${said}</failure>`;
      await Bun.write(
        join(dir, '1.xml'),
        report(
          `<testcase name="a" file="packages/a.test.ts"/><testcase name="a" file="packages/a.test.ts"><skipped/></testcase><testcase name="c" file="packages/a.test.ts"/>`,
        ),
      );
      await Bun.write(
        join(dir, '2.xml'),
        report(
          `<testcase name="b &gt; adds" file="packages/b.test.ts">${failure('Expected: 1&#10;API_TOKEN=hunter2-long')}</testcase>`,
        ),
      );
      await Bun.write(join(dir, '3.xml'), '<testsuites><testsuite name="cut short">');
      const steps = [{ ok: false, output: printed, findings: [] }];
      return result(JSON.stringify({ ok: false, steps }));
    };
    const doc = await huntRound({ root: '.', suite: 'unit', seed: 5, round: 1, runner });
    expect(doc.failures.map(({ test, excerpt }) => [test, excerpt])).toEqual([
      ['b > adds', 'Expected: 1\nAPI_TOKEN=[redacted]'],
      // No report tells of it, so the console does, by its rule.
      ['b > lost with its process', '[redacted]'],
    ]);
    // `a` was skipped once under its name: only what passed each time it is named passed.
    expect(doc.passed).toEqual([{ file: 'packages/a.test.ts', tests: ['c'] }]);
  });

  test('a run killed at its deadline still names what its finished processes reported', async () => {
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      await Bun.write(
        join(command[3] ?? '', '1.xml'),
        '<testsuites><testsuite name="f"><testcase name="a" file="a.test.ts"><failure/></testcase></testsuite></testsuites>',
      );
      return { ...result('killed'), code: null, timedOut: true };
    };
    const doc = await huntRound({ root: '.', suite: 'unit', seed: 5, round: 1, runner });
    expect(doc.failures.map((one) => one.test)).toEqual(['a']);
    expect(doc.findings.map((one) => one.code)).toEqual(['X_FLAKE_HUNT_UNREADABLE']);
  });

  test('one killed before its process wrote a report still names who the console had failed', async () => {
    const printed =
      'packages/a.test.ts:\nExpected: 1\n(fail) a > adds [2.00ms]\n(fail) told [1.00ms]';
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      await Bun.write(
        join(command[3] ?? '', '1.xml'),
        '<testsuites><testsuite name="f"><testcase name="told" file="packages/a.test.ts"><failure message="E"/></testcase></testsuite></testsuites>',
      );
      return { ...result(printed), code: null, timedOut: true };
    };
    const doc = await huntRound({ root: '.', suite: 'unit', seed: 5, round: 1, runner });
    expect(doc.failures).toEqual([
      { file: 'packages/a.test.ts', test: 'told', excerpt: 'E' },
      { file: 'packages/a.test.ts', test: 'a > adds', excerpt: 'Expected: 1' },
    ]);
  });

  // Two files of one name in two processes, or one file run in both: the pass hid the failure.
  test('a failure the console names is one, whatever another process reported of that name', async () => {
    const printed = 'packages/a.test.ts:\nExpected: 1\n(fail) a > adds [2.00ms]';
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      await Bun.write(
        join(command[3] ?? '', '1.xml'),
        '<testsuites><testsuite name="f"><testcase name="a &gt; adds" file="packages/a.test.ts"/></testsuite></testsuites>',
      );
      return result(JSON.stringify({ ok: false, steps: [{ ok: false, output: printed }] }));
    };
    const doc = await huntRound({ root: '.', suite: 'unit', seed: 5, round: 1, runner });
    expect(doc.failures).toEqual([
      { file: 'packages/a.test.ts', test: 'a > adds', excerpt: 'Expected: 1' },
    ]);
  });

  // An issue's title has the first line alone, so a pass under it may be another test's.
  test('a test whose name goes on past its first line passed for no issue', async () => {
    const runner = async (command: readonly string[]): Promise<RunResult> => {
      await Bun.write(
        join(command[3] ?? '', '1.xml'),
        '<testsuites><testsuite name="f"><testcase name="reads&#10;two" file="a.test.ts"/><testcase name="b" file="a.test.ts"/></testsuite></testsuites>',
      );
      return result('{"ok":true}', 0);
    };
    const doc = await huntRound({ root: '.', suite: 'unit', seed: 5, round: 1, runner });
    expect(doc.passed).toEqual([{ file: 'a.test.ts', tests: ['b'] }]);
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
