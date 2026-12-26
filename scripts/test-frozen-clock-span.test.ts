// Fixtures keep frozen-clock duration mistakes distinct from deliberate clock assertions.
import { expect, setDefaultTimeout, test } from 'bun:test';
import { planNewApp } from '../packages/cli/src/cmd-new';
import { render } from './lib/log';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import {
  frozenClockSpanFindings,
  frozenClockSpanResult,
  scanFrozenClockSpans,
} from './test-frozen-clock-span';

// The corpus check reads the real tree and shares the repository-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const path = 'packages/core/src/span.test.ts';
const scan = (source: string) => scanFrozenClockSpans(path, source);
const start = 'const started = Date.now();\n';

for (const body of [
  'expect(Date.now() - started).toBeLessThan(2_000);',
  'expect(\n Date.now() - started\n).toBeLessThanOrEqual(2000);',
  'expect(Date.now() - started < 2000).toBe(true);',
  'const ended = Date.now(); expect(ended - started).toBeLessThan(2000);',
  'const elapsed = Date.now() - started; const alias = elapsed; expect(alias).toBeLessThan(2000);',
  'throw new Error(`took ${Date.now() - started} ms`);',
  'const elapsed = Date.now() - started; throw new E("took " + elapsed);',
  'throw new E({ cause: `took ${Date.now() - started} ms` });',
  'expect(true, `took ${Date.now() - started} ms`).toBe(true);',
]) {
  test(`reports ${body}`, () => {
    const sites = scan(start + body);
    expect(sites.length).toBeGreaterThan(0);
    expect(sites[0]).toMatchObject({ code: 'X_TEST_FROZEN_CLOCK_SPAN' });
    const line = body.startsWith('expect(\n') ? 3 : 2;
    expect(sites[0]?.at).toBe(`${path}:${line}`);
    expect(sites[0]?.fix).toContain('performance.now()');
    expect(sites[0]?.fix).toContain('advanceClock');
    expect(sites[0]?.fix).toContain('exact');
  });
}

for (const source of [
  start + 'advanceClock(4000); expect(Date.now() - started).toBe(4000);',
  'new Date(Date.now() - DAY_MS);',
  'const started = performance.now(); expect(performance.now() - started).toBeLessThan(2000);',
  start + 'realClock(); expect(Date.now() - started).toBeLessThan(2000);',
  'const started = Date.parse(value); expect(Date.now() - started).toBeLessThan(2000);',
  start + 'function other(started: number) { expect(Date.now() - started).toBeLessThan(2000); }',
  start + '{ const started = Date.parse(value); expect(Date.now() - started).toBeLessThan(2000); }',
  '{ const started = Date.now(); } expect(Date.now() - started).toBeLessThan(2000);',
  'expect(Date.now() - started).toBeLessThan(2000); const started = Date.now();',
  start + 'started = Date.parse(value); expect(Date.now() - started).toBeLessThan(2000);',
  'const fixture = `const started = Date.now(); expect(Date.now() - started).toBeLessThan(2000);`;',
  '// const started = Date.now(); expect(Date.now() - started).toBeLessThan(2000);',
  'const re = /realClock()/; const fixture = "Date.now() - started";',
  start + 'expect(Date.now() - started).toBeGreaterThan(0);',
  start + 'expect(Date.now() - started).toBe(0);',
  start + 'new Set([Date.now() - started]);',
]) {
  test(`leaves legitimate or non-executable input alone: ${source}`, () => {
    expect(scan(source)).toEqual([]);
  });
}

test('comments, strings, regexes and declarations are not realClock calls', () => {
  for (const prefix of [
    '// realClock();\n',
    'const text = "realClock()"; ',
    'const fixture = `realClock()`; ',
    'const regex = /realClock()/; ',
    'function realClock() {} ',
  ]) {
    expect(scan(prefix + start + 'expect(Date.now() - started).toBeLessThan(2000);')).toHaveLength(
      1,
    );
  }
});

test('a shadow in a sibling test does not erase a capture', () => {
  expect(
    scan(`test('a', () => { const started = Date.parse(value); });
    test('b', () => { ${start} expect(Date.now() - started).toBeLessThan(2); });`),
  ).toHaveLength(1);
});

test('result renderer exposes the finding and failing JSON verdict', () => {
  const findings = scan(start + 'expect(Date.now() - started).toBeLessThan(2000);');
  const result = JSON.parse(render(frozenClockSpanResult(findings), true));
  expect(result.ok).toBe(false);
  expect(result.findings).toEqual(findings);
  expect(frozenClockSpanResult([]).ok).toBe(true);
});

test('x new test files are clean, with and without the example', () => {
  for (const example of [true, false]) {
    const files = planNewApp({ name: 'demoapp', example }).filter((file) =>
      /\.test\.tsx?$/.test(file.path),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(typeof file.contents).toBe('string');
      if (typeof file.contents !== 'string') return expect.unreachable('test source is text');
      expect(scanFrozenClockSpans(file.path, file.contents)).toEqual([]);
    }
  }
});

test('the repository test corpus is clean', async () => {
  expect(await frozenClockSpanFindings(repoRoot())).toEqual([]);
});
