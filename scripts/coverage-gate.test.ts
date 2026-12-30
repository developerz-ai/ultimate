// The two halves that decide a package's verdict, driven directly: the lcov scoping that undoes
// Bun's cross-package dilution, and the ratchet that fails in both directions.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the unloaded-file fixture is a real tree on disk.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { COVERAGE_BAR } from '../packages/cli/src/coverage-floor';
import { judge, noReport, suiteFailure, unitFailure } from './coverage-gate';
import { COVERAGE_PINS, COVERAGE_TARGET, PIN_SLACK, TARGET_CLEARED } from './lib/coverage-pins';
import {
  readingOf,
  scopeLcov,
  unimportedSources,
  withUnloadedCounted,
} from './lib/coverage-reading';
import { UNIT_TIMEOUT_MS } from './lib/coverage-schedule';
import { SCRIPTS_UNIT, unitOf, unitsToGate } from './lib/coverage-units';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

// Reads the real tree, so it runs on the repo-scan backstop rather than Bun's 5000ms
// default — see `REPO_SCAN_TIMEOUT_MS`. A backstop, not an assertion: nothing here is meant
// to take minutes, and a test that does has hung.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

/** Two records for the package under test, one for a package it merely imported. */
const LCOV = [
  'SF:packages/cache/src/tiers.ts',
  'FNF:10',
  'FNH:10',
  'LF:100',
  'LH:99',
  'end_of_record',
  'SF:packages/cache/src/redis.ts',
  'FNF:10',
  'FNH:9',
  'LF:100',
  'LH:98',
  'end_of_record',
  'SF:packages/core/src/logger.ts',
  'FNF:100',
  'FNH:1',
  'LF:1000',
  'LH:10',
  'end_of_record',
].join('\n');

describe('scoping an lcov report to one package', () => {
  test('a package imported by the run does not count against the package under test', () => {
    // The whole reason this gate exists: folded in, core's 1% would drag cache from 98.5% to 5%.
    expect(scopeLcov(LCOV, 'cache')).toEqual({
      pkg: 'cache',
      lines: 98.5,
      funcs: 95,
      measured: 200,
      unimported: [],
    });
  });

  test('a test file is not its own coverage', () => {
    const withTest = `${LCOV}\nSF:packages/cache/src/redis.test.ts\nFNF:50\nFNH:50\nLF:500\nLH:500\nend_of_record`;
    // Counting the test would push cache to 99.6% by measuring the tests' own execution.
    expect(scopeLcov(withTest, 'cache').measured).toBe(200);
  });

  test('an excluded path is not counted — generated glyphs are output volume, not tested surface', () => {
    const withGlyphs = `${LCOV}\nSF:packages/ui/src/icons/glyphs/a.ts\nFNF:1\nFNH:0\nLF:900\nLH:0\nend_of_record`;
    expect(scopeLcov(withGlyphs, 'ui').measured).toBe(0);
  });

  test("a tracked app's own package of the same name is NOT this package", () => {
    // `examples/dummy/packages/mcp/src/` contains `packages/mcp/src/`, so a substring test folded
    // the reference app's sources into the framework package's reading — @ultimat3/mcp measured
    // 96.99% while its own sources were at 100%, carrying 35 lines belonging to an app that is
    // gated on its own ratchet.
    const nested = `${LCOV}\nSF:examples/dummy/packages/cache/src/tools.ts\nFNF:3\nFNH:0\nLF:66\nLH:31\nend_of_record`;
    expect(scopeLcov(nested, 'cache').measured).toBe(200);
  });

  test('a report naming no file of this package measures nothing, rather than 100%', () => {
    // The false green: 0/0 is not a pass, and `judge` must be handed the zero to say so.
    expect(scopeLcov(LCOV, 'realtime')).toEqual({
      pkg: 'realtime',
      lines: 0,
      funcs: 0,
      measured: 0,
      unimported: [],
    });
  });
});

describe('a file with no lcov record at all', () => {
  test('an unimported file is reported, and is NOT a zero in the percentage', () => {
    // This is the whole point: bun records a file only when something imports it, so a module no
    // test reaches is absent from BOTH halves of the fraction and makes the number read higher.
    // `@ultimat3/ui` had 16 of these; its denominator grew 2,922 -> 3,286 once they were imported.
    const reading = {
      pkg: 'demo',
      lines: 99,
      funcs: 99,
      measured: 100,
      unimported: ['packages/demo/src/never-imported.ts'],
    };
    const codes = judge(reading, undefined).findings.map((f) => f.code);
    expect(codes).toContain('X_COVERAGE_UNMEASURED');
  });

  test('no unimported files is silent', () => {
    const reading = { pkg: 'demo', lines: 99, funcs: 99, measured: 100, unimported: [] };
    expect(judge(reading, undefined).findings).toEqual([]);
  });
});

describe('the ratchet', () => {
  const reading = (lines: number, funcs: number, measured = 100) => ({
    pkg: 'demo',
    lines,
    funcs,
    measured,
    unimported: [],
  });

  test('nothing measured is refused, and is not reported as being below the target', () => {
    const codes = judge(reading(0, 0, 0), undefined).findings.map((f) => f.code);
    expect(codes).toEqual(['X_COVERAGE_UNMEASURED']);
  });

  test('an unpinned package must clear the target', () => {
    expect(judge(reading(COVERAGE_TARGET, COVERAGE_TARGET), undefined).findings).toEqual([]);
    expect(judge(reading(COVERAGE_TARGET - 0.1, 99), undefined).findings[0]?.code).toBe(
      'X_COVERAGE_BELOW',
    );
  });

  test('functions are judged as well as lines — a package may pass one and fail the other', () => {
    // packages/time measured 94.6% lines against 88.67% functions, so a lines-only gate would
    // have called it green while a tenth of its functions were never called.
    expect(judge(reading(99, COVERAGE_TARGET - 1), undefined).findings[0]?.code).toBe(
      'X_COVERAGE_BELOW',
    );
  });

  test('a pinned package holds at its pin and fails below it', () => {
    const pin = { lines: 80, funcs: 80, why: 'being written' };
    expect(judge(reading(80, 80), pin).findings).toEqual([]);
    expect(judge(reading(79.9, 80), pin).findings[0]?.code).toBe('X_COVERAGE_BELOW');
  });

  test('a pin the package has outgrown is stale — the ratchet tightens, it does not become a ceiling', () => {
    const pin = { lines: 80, funcs: 80, why: 'being written' };
    expect(judge(reading(96, 96), pin).findings[0]?.code).toBe('X_COVERAGE_PIN_STALE');
    expect(judge(reading(80 + PIN_SLACK, 80 + PIN_SLACK), pin).findings[0]?.code).toBe(
      'X_COVERAGE_PIN_STALE',
    );
  });

  // README's facts table quotes every pin; an edit without `readme-facts --write` reds its drift.
  test('both stale-pin fixes name the readme-facts rewrite the pin edit owes', () => {
    const pin = { lines: 80, funcs: 80, why: 'being written' };
    for (const measured of [96, 80 + PIN_SLACK]) {
      const [finding] = judge(reading(measured, measured), pin).findings;
      expect(finding?.fix).toContain('then: bun run scripts/readme-facts.ts --write');
    }
  });

  test('drift under the slack is not reported — one uncovered line must not fail the build twice', () => {
    const pin = { lines: 80, funcs: 80, why: 'being written' };
    expect(judge(reading(80.5, 80.5), pin).findings).toEqual([]);
  });

  // The number of a cut unit moves with how its files are dealt. At the target itself it was red with
  // the pin in one run and red without it in the next.
  test('a pinned package at the target keeps its pin until it is clear of it', () => {
    const pin = { lines: 95, funcs: 94.3, why: 'a lower bound' };
    for (const funcs of [COVERAGE_TARGET - 0.1, COVERAGE_TARGET, COVERAGE_TARGET + 0.01])
      expect(judge(reading(96.86, funcs), pin).findings, String(funcs)).toEqual([]);
    // Written out, and each metric alone short of it: read off the constant, any margin passed.
    const codes = (lines: number, funcs: number) =>
      judge(reading(lines, funcs), pin).findings.map(({ code }) => code);
    expect(codes(95.5, 95.5)).toEqual(['X_COVERAGE_PIN_STALE']);
    expect([codes(95.49, 95.5), codes(95.5, 95.49)]).toEqual([[], []]);
    expect(TARGET_CLEARED).toBe(95.5);
  });

  // It said to raise the pin to 95/95, and a pin at the target is refused by the test of the table.
  test('the pin a stale one is raised to is a pin: under the target, in one metric at least', () => {
    const pin = { lines: 86, funcs: 91, why: 'far under it' };
    const raised = (lines: number, funcs: number) =>
      judge(reading(lines, funcs), pin).findings.map(
        ({ fix }) => /to lines: (\d+), funcs: (\d+)/.exec(fix)?.slice(1).map(Number) ?? fix,
      );
    expect(raised(94.9, 94.9)).toEqual([[94, 94]]);
    expect(raised(97.2, 94.9)).toEqual([[97, 94]]);
    // Held by the pin it has, and about to be clear of it.
    expect([raised(95.4, 95.4), raised(97.2, 95), raised(95, 97.2)]).toEqual([[], [], []]);
    // Clear of it, it is no pin to raise: the entry is found by its name, and goes.
    expect(raised(95.5, 95.5)).toEqual([
      expect.stringMatching(
        /^grep -nE "\^ {2}'\?demo'\?:" scripts\/lib\/coverage-pins\.ts {3}# delete that entry from COVERAGE_PINS/,
      ),
    ]);
  });

  test('a package over the target with no pin is silent', () => {
    expect(judge(reading(99, 99), undefined).findings).toEqual([]);
  });
});

describe('unimportedSources', () => {
  const FILE = 'packages/money/src/money.ts';

  test('an app package of the same name does not answer for the framework one', () => {
    // The collision `scopeLcov` fixed with `startsWith`, re-entered one screen below through
    // `endsWith('/' + rel)`: both tracked apps carry `packages/money/src/`, so this record used to
    // mark the FRAMEWORK file as covered and X_COVERAGE_UNIMPORTED went quiet over it.
    const lcov = `SF:examples/dummy/${FILE}\nend_of_record\n`;
    expect(unimportedSources(repoRoot(), 'money', lcov)).toContain(FILE);
  });

  test('a record for the file itself still counts, absolute or root-relative', () => {
    const root = repoRoot();
    expect(unimportedSources(root, 'money', `SF:${FILE}\nend_of_record\n`)).not.toContain(FILE);
    expect(unimportedSources(root, 'money', `SF:./${FILE}\nend_of_record\n`)).not.toContain(FILE);
    expect(unimportedSources(root, 'money', `SF:${root}/${FILE}\nend_of_record\n`)).not.toContain(
      FILE,
    );
  });
});

describe('a suite that fails alone', () => {
  // The run had no deadline: a suite that hung held the gate, and its CI job, until the runner died.
  test('a suite killed at its deadline is X_SPAWN_TIMED_OUT, never a coverage reading', () => {
    const failure = unitFailure('money', {
      code: null,
      output: '(pass) money > adds',
      timedOut: true,
    });
    expect(failure?.code).toBe('X_SPAWN_TIMED_OUT');
    expect(failure?.cause).toContain(`within ${String(UNIT_TIMEOUT_MS)} ms`);
    expect(failure?.fix).toContain('bun run scripts/coverage-gate.ts --package money --json');
  });

  test('a finished run is judged on its exit code and its whole output', () => {
    expect(unitFailure('money', { code: 0, output: '', timedOut: false })).toBeUndefined();
    const failure = unitFailure('money', {
      code: 1,
      output: '(fail) money > probe',
      timedOut: false,
    });
    expect(failure?.code).toBe('X_TEST_FAILED');
    expect(failure?.cause).toContain('(fail) money > probe');
  });

  // The defect: the exit code was never read, so a red suite with an lcov on disk passed.
  // The finding stands in a public CI log, and GitHub masks only the secrets it was told of.
  test('no finding repeats a credential the suite printed', () => {
    const secret = 'sk-live-4f9a81c2';
    const words = [
      unitFailure('core', { code: null, output: `(pass) logs API_KEY=${secret}`, timedOut: true }),
      unitFailure('core', { code: 1, output: `{"apiKey":"${secret}"}`, timedOut: false }),
      unitFailure('core', {
        code: 1,
        output: `error: x\n+ "password": "${secret}"\n(fail) a [1.00ms]`,
        timedOut: false,
      }),
      noReport('core', { output: `connect postgres://app:${secret}@db/app` }),
    ];
    for (const finding of words) {
      expect(finding?.cause).toContain('[redacted]');
      expect(JSON.stringify(finding)).not.toContain(secret);
    }
  });

  test('a file whose name holds a secret value reported all the same', () => {
    process.env['ZZ_SECRET_TOKEN'] = 'tok-in-a-name';
    try {
      const output = 'src/tok-in-a-name.test.ts:\n(pass) a [1.00ms]';
      const files = ['src/tok-in-a-name.test.ts'];
      const ran = { code: null, output, timedOut: true };
      expect(unitFailure('core', ran, 1_000, files)?.cause).toEndWith('never reported: (none)');
    } finally {
      delete process.env['ZZ_SECRET_TOKEN'];
    }
  });

  // It timed out before its header, so its path is the finding's own word and none of the output's.
  test('a file that never reported is named without the secret value in its name', () => {
    process.env['ZZ_SECRET_TOKEN'] = 'tok-in-a-name';
    try {
      const files = ['src/tok-in-a-name.test.ts', 'src/plain.test.ts'];
      const ran = { code: null, output: '(pass) a [1.00ms]', timedOut: true };
      const cause = unitFailure('core', ran, 1_000, files)?.cause ?? '';
      expect(cause).not.toContain('tok-in-a-name');
      expect(cause).toContain('[redacted]');
      expect(cause).toContain('src/plain.test.ts');
      const red = { code: 1, output: `${files[0]}:\n(fail) a`, timedOut: false };
      expect(unitFailure('core', red, 1_000, files)?.cause).not.toContain('tok-in-a-name');
    } finally {
      delete process.env['ZZ_SECRET_TOKEN'];
    }
  });

  test('a non-zero exit is X_TEST_FAILED, naming the failing tests', () => {
    const stderr = [
      'error: expect(received).toBe(expected)',
      '(pass) money > adds',
      '(fail) money > probe [0.27ms]',
    ].join('\n');
    const failure = suiteFailure('money', 1, stderr);
    expect(failure?.code).toBe('X_TEST_FAILED');
    expect(failure?.cause).toContain('(fail) money > probe');
    expect(failure?.cause).not.toContain('(pass)');
    expect(failure?.fix).toContain('bun test ./packages/money');
  });

  // A CI-only flake reported as `expect(received).toEqual(expected)` alone named no cause: the
  // received value is what tells a race from a bug, and only the diff carries it.
  test("the cause carries the assertion's diff, so a CI-only failure can be root-caused", () => {
    const stderr = [
      'error: expect(received).toEqual(expected)',
      '  [',
      '-   "GET /eager soft",',
      '+   "GET /eager prefetch",',
      '  ]',
      '(fail) nav > clears [3ms]',
    ].join('\n');
    const cause = suiteFailure('cli', 1, stderr)?.cause ?? '';
    expect(cause).toMatch(/-\s+"GET \/eager soft"/);
    expect(cause).toMatch(/\+\s+"GET \/eager prefetch"/);
  });

  test('a failure no line names carries the end of the run instead', () => {
    const stderr = [
      ...Array.from({ length: 30 }, (_, i) => `line ${String(i)}`),
      '# Unhandled error between tests',
      'PolicyError: X_PERMISSION_UNKNOWN',
    ].join('\n');
    const cause = suiteFailure('testing', 1, stderr)?.cause ?? '';
    expect(cause).toContain('exit 1');
    expect(cause).toContain('PolicyError: X_PERMISSION_UNKNOWN');
    expect(cause).not.toContain('line 0 |');
  });

  test("a GitHub Actions annotation names the failure: Bun's own report there", () => {
    const out = '::error file=a.test.ts,line=3,title=probe::expect(received).toBe(expected)';
    expect(suiteFailure('testing', 1, out)?.cause).toContain('::error file=a.test.ts');
  });

  test('a zero exit is no failure, whatever stderr says', () => {
    expect(suiteFailure('money', 0, '(fail) not really')).toBeUndefined();
  });

  // 2026-12-25, CI: one of 442 files with such a hook, and the finding did not say which.
  test('the file of a failure is named, which `(unnamed)` for a hook does not say', () => {
    const out = [
      '::group::packages/cli/src/ci-runs.test.ts:',
      '(pass) unit · runs > cancelled and timed out are not green [0.17ms]',
      '::endgroup::',
      '::group::packages/cli/src/dev-hook.test.ts:',
      '(fail) (unnamed) [5162.15ms]',
      '  ^ a beforeEach/afterEach hook timed out for this test.',
      '::endgroup::',
      '1 tests failed:',
      '(fail) (unnamed) [5162.15ms]',
    ].join('\n');
    const cause = suiteFailure('cli', 1, out)?.cause;
    expect(cause).toStartWith(
      'bun test ./packages/cli failed when run alone in packages/cli/src/dev-hook.test.ts\n      (fail) (unnamed)',
    );
    // Bun's summary says it again, and there is room for twelve.
    expect(cause?.split('(fail) (unnamed)')).toHaveLength(2);
    expect(cause).not.toContain('(pass)');
  });

  // `secret-compare.test.ts` has such a title: each failure after it was hidden. No raw word is shown for it.
  test('a title that looks like an open credential hides no red file of ours', () => {
    const red = ['b.test.ts:', '(fail) s3cr3t-a', 's3cr3t.test.ts:', '(fail) s3cr3t-b'];
    const output = ["(pass) inert, as `token === '`", ...red].join('\n');
    // The first ends like the red one, and is another file.
    const files = ['scripts/ab.test.ts', 'scripts/b.test.ts'];
    const ran = { code: 1, output, timedOut: false };
    const cause = unitFailure('scripts', ran, 1_000, files)?.cause;
    expect(cause).toStartWith('bun test ./scripts failed when run alone in scripts/b.test.ts\n');
    expect(cause).toContain('[the rest is not shown:');
    expect(cause).not.toContain('s3cr3t');
  });

  test('a file is named once however many of its tests are red, and five files at most', () => {
    const red = (file: string): readonly string[] => [
      `${file}.test.ts:`,
      '(fail) one',
      '(fail) two',
    ];
    const cause = suiteFailure(
      'cli',
      1,
      ['a', 'b', 'c', 'd', 'e', 'f'].flatMap(red).join('\n'),
    )?.cause;
    expect(cause).toStartWith(
      'bun test ./packages/cli failed when run alone in a.test.ts, b.test.ts, c.test.ts, d.test.ts, e.test.ts\n      (fail) one',
    );
  });

  test('a hook timeout is named, and a word merely containing the phrase is not', () => {
    const cause = suiteFailure(
      'cli',
      1,
      'beforeAll timed out after 5000ms\nuntimed outcomes',
    )?.cause;
    expect(cause).toContain('beforeAll timed out after 5000ms');
    expect(cause).not.toContain('untimed outcomes');
  });
});

describe('the units --all gates', () => {
  const units = unitsToGate(repoRoot());

  test('every workspace with a src/, and scripts — sorted', () => {
    expect(units).toContain('core');
    expect(units).toContain('create-ultimate');
    expect(units).toContain(SCRIPTS_UNIT.name);
    expect([...units].sort()).toEqual([...units]);
    const packages = [
      ...new Bun.Glob('packages/*/src').scanSync({ cwd: repoRoot(), onlyFiles: false }),
    ];
    expect(units).toHaveLength(packages.length + 1);
  });

  test('scripts is measured under scripts/, a package under its own src/', () => {
    expect(unitOf('scripts')).toBe(SCRIPTS_UNIT);
    expect(unitOf('cache').source).toBe('packages/cache/src/');
    const lcov = [
      'SF:scripts/boundaries.ts',
      'FNF:4',
      'FNH:3',
      'LF:10',
      'LH:9',
      'end_of_record',
      'SF:scripts/boundaries.test.ts',
      'FNF:1',
      'FNH:0',
      'LF:90',
      'LH:0',
      'end_of_record',
      'SF:examples/dummy/scripts/test-setup.ts',
      'FNF:1',
      'FNH:0',
      'LF:90',
      'LH:0',
      'end_of_record',
    ].join('\n');
    const reading = scopeLcov(lcov, 'scripts');
    expect(reading.measured).toBe(10);
    expect(reading.lines).toBe(90);
    expect(reading.funcs).toBe(75);
    expect(judge({ ...reading, lines: 10, funcs: 10 }, undefined).findings[0]?.at).toBe('scripts');
    expect(suiteFailure('scripts', 1, '')?.fix).toContain('bun test ./scripts');
  });

  test('one bar: the target is the constant an app is held to, and a pin is under it with a reason', () => {
    expect(COVERAGE_TARGET).toBe(COVERAGE_BAR);
    for (const [name, pin] of Object.entries(COVERAGE_PINS)) {
      expect(units).toContain(name);
      expect(pin.lines < COVERAGE_TARGET || pin.funcs < COVERAGE_TARGET).toBe(true);
      expect(pin.why.trim().length).toBeGreaterThan(20);
    }
  });

  test('a scripts file no test loads counts at zero instead of vanishing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-coverage-units-'));
    try {
      await Bun.write(
        join(root, 'scripts/never-loaded.ts'),
        'export const a = (): number => 1;\nexport const b = (): number => 2;\n',
      );
      const lcov = 'SF:scripts/loaded.ts\nFNF:2\nFNH:2\nLF:2\nLH:2\nend_of_record\n';
      const scoped = {
        ...scopeLcov(lcov, 'scripts'),
        unimported: unimportedSources(root, 'scripts', lcov),
      };
      expect(scoped.lines).toBe(100);
      expect(scoped.unimported).toEqual(['scripts/never-loaded.ts']);
      const counted = withUnloadedCounted(root, scoped, lcov);
      // `readingOf` is the one path both a whole unit and a folded one are read through.
      expect(readingOf(root, 'scripts', lcov)).toEqual(counted);
      expect(readingOf(root, 'money', lcov).measured).toBe(0);
      expect(counted.unimported).toEqual([]);
      expect(counted.measured).toBe(4);
      expect(counted.lines).toBe(50);
      expect(counted.funcs).toBe(50);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
