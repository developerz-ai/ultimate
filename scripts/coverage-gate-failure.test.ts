// A credential cut in the console must not cut the independently framed failure names.

import { expect, test } from 'bun:test';
// why: Bun has no temporary directory, recursive removal or path-join primitive.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measure, unitFailure } from './coverage-gate';
import { coverageJUnitPath, testCommand } from './lib/coverage-command';
import { unitOf } from './lib/coverage-units';
import { render } from './lib/log';
import { run } from './lib/run';
import { ScriptError } from './lib/script-error';

const OUTPUT = [
  'a.test.ts:',
  "(pass) example token === 'synthetic-console-value",
  '(fail) ambiguous-console-continuation',
  '(fail) group > first & second',
  '(fail) group > rejects token=synthetic-title-value',
].join('\n');

const REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites><testsuite>
  <testcase name="group &gt; first &amp; second"><failure>private-failure-body</failure></testcase>
  <testcase name="group &gt; rejects token=synthetic-title-value"><failure/></testcase>
  <testcase name="passing-title"/>
  <testcase name="retry-only-title"><flakyFailure/></testcase>
</testsuite></testsuites>`;

function expectNames(report: string, raw = OUTPUT): void {
  const ran = { code: 1, output: raw, timedOut: false };
  const finding = unitFailure('cli', ran, 1_000, ['a.test.ts'], report);
  expect(finding?.code).toBe('X_TEST_FAILED');
  const result = {
    ok: false,
    script: 'coverage-gate',
    summary: 'failed',
    findings: finding ? [finding] : [],
  };
  const json = JSON.parse(render(result, true)) as { findings: { cause: string }[] };
  for (const output of [render(result, false), json.findings[0]?.cause ?? '']) {
    const cut = output.indexOf('[the rest is not shown:');
    expect(cut).toBeGreaterThanOrEqual(0);
    const beforeCut = output.slice(0, cut);
    expect(beforeCut).toMatch(/^ +\(fail\) group > first & second$/m);
    expect(beforeCut).toMatch(/^ +\(fail\) group > rejects token=\[redacted\]$/m);
    expect(output.match(/\(fail\) group > first & second/g)).toHaveLength(1);
    expect(output.match(/\(fail\) group > rejects token=/g)).toHaveLength(1);
    expect(output).not.toMatch(
      /synthetic-(?:console|title)-value|ambiguous-console-continuation|passing-title|retry-only-title|private-failure-body/,
    );
  }
}

test('independent failure names survive an earlier credential cut', () => {
  expectNames(REPORT);
});

test('report names are capped with an explicit omitted count', () => {
  for (const count of [12, 15]) {
    const report = `<testsuites><testsuite>${Array.from(
      { length: count },
      (_, i) => `<testcase name="case ${String(i)}"><failure/></testcase>`,
    ).join('')}</testsuite></testsuites>`;
    const cause =
      unitFailure(
        'cli',
        {
          code: 1,
          output: 'error: shared setup failed\nExpected: ready\nReceived: broken',
          timedOut: false,
        },
        1_000,
        [],
        report,
      )?.cause ?? '';
    expect(cause.match(/^ +\(fail\)/gm)).toHaveLength(12);
    expect(cause).toContain('(fail) case 11');
    expect(cause).not.toContain('(fail) case 12');
    if (count > 12) expect(cause).toContain('and 3 more');
    else expect(cause).not.toContain('and 0 more');
    expect(cause).toContain('error: shared setup failed');
    expect(cause).toContain('Expected: ready | Received: broken');
  }
});

test('a report preserves assertion messages even when the annotation title names the test', () => {
  const report =
    '<testsuites><testsuite><testcase name="probe"><failure/></testcase></testsuite></testsuites>';
  const output = '::error file=a.test.ts,line=3,title=probe::expect(received).toBe(expected)';
  const cause = unitFailure('cli', { code: 1, output, timedOut: false }, 1_000, [], report)?.cause;
  expect(cause).toContain('(fail) probe');
  expect(cause).toContain(output);
});

test('a report suppresses only annotations repeating a failure or error line', () => {
  const output = [
    'error: shared setup failed',
    '::error file=a.test.ts,title=setup::shared setup failed',
    '::error file=a.test.ts,title=repeat::group > first & second',
    '::error file=a.test.ts,title=group > first & second::expect(received).toBe(expected)',
    '::error file=b.test.ts,title=socket::connection closed unexpectedly',
    '::error file=c.test.ts::group > first & second could not finish cleanup',
  ].join('\n');
  const cause = unitFailure('cli', { code: 1, output, timedOut: false }, 1_000, [], REPORT)?.cause;
  expect(cause).toContain('::error file=b.test.ts,title=socket::connection closed unexpectedly');
  expect(cause).toContain(
    '::error file=c.test.ts::group > first & second could not finish cleanup',
  );
  expect(cause).not.toContain('::error file=a.test.ts,title=setup::shared setup failed');
  expect(cause).not.toContain('::error file=a.test.ts,title=repeat::group > first & second');
  expect(cause).toContain(
    '::error file=a.test.ts,title=group > first & second::expect(received).toBe(expected)',
  );
  expect(cause).toContain('error: shared setup failed');
});

test('report names cannot introduce diagnostic lines', () => {
  const report = REPORT.replace('first &amp; second', 'first\n::error::second');
  const finding = unitFailure(
    'cli',
    { code: 1, output: OUTPUT, timedOut: false },
    1_000,
    [],
    report,
  );
  expect(finding?.cause).toContain(String.raw`(fail) group > first\n::error::second`);
  expect(finding?.cause).not.toContain('\n::error::');
});

test('a truncated JUnit report cannot publish even a complete case inside it', () => {
  const finding = unitFailure(
    'cli',
    { code: 1, output: OUTPUT, timedOut: false },
    1_000,
    ['a.test.ts'],
    REPORT.replace('</testsuites>', ''),
  );
  expect(finding?.code).toBe('X_TEST_FAILED');
  expect(finding?.cause).toContain('[the rest is not shown:');
  expect(finding?.cause).not.toMatch(/first & second|ambiguous-console-continuation/);
});

test('Bun merges final failure names across parallel coverage workers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coverage-failure-'));
  try {
    await Bun.write(join(root, 'docker/test-services.env'), '');
    const files = ['a.test.ts', 'b.test.ts'];
    await Bun.write(
      join(root, 'a.test.ts'),
      `
      import { describe, expect, test } from 'bun:test';
      console.log("(pass) example token === 'synthetic-console-value");
      describe('group', () => {
        test('first & second', () => expect.unreachable('private-failure-body'));
        test('passing-title', () => {});
        let attempts = 0;
        test('retry-only-title', { retry: 1 }, () => expect(++attempts).toBe(2));
      });
    `,
    );
    await Bun.write(
      join(root, 'b.test.ts'),
      `
      import { describe, expect, test } from 'bun:test';
      describe('group', () => {
        test('rejects token=synthetic-title-value', () => expect(false).toBe(true));
      });
    `,
    );
    const dir = join(root, 'coverage');
    const argv = testCommand(unitOf('cli'), dir, 2, { files });
    const ran = await run(
      [...argv.slice(0, -files.length), '--parallel-delay=0', ...argv.slice(-files.length)],
      { cwd: root, env: { PATH: Bun.env['PATH'] }, timeoutMs: 10_000 },
    );
    expect(ran.code).toBe(1);
    expect(ran.output).toContain('first & second');
    const open = OUTPUT.split('\n').slice(0, 3).join('\n');
    expectNames(await Bun.file(coverageJUnitPath(dir)).text(), `${open}\n${ran.output}`);
    try {
      await measure(
        root,
        { name: 'cli', unit: 'cli', part: { unit: 'cli', index: 1, total: 1, files } },
        { workers: 2, timeoutMs: 10_000, timings: undefined },
      );
      expect.unreachable('the failing suite must produce a finding');
    } catch (error) {
      if (!(error instanceof ScriptError)) throw error;
      expect(error.code).toBe('X_TEST_FAILED');
      expect(error.cause).toContain('(fail) group > first & second');
      expect(error.cause).toContain('(fail) group > rejects token=[redacted]');
      expect(error.cause).toContain('[the rest is not shown:');
      expect(error.cause).not.toContain('synthetic-console-value');
    }
    expect(await Bun.file(coverageJUnitPath(join(root, '.x/coverage/cli'))).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
