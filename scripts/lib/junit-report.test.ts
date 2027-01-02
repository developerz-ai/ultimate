// `junit-report.ts` over what Bun 1.5 writes with `--reporter-junit-suites=flat`, and over what it
// never writes: each test's name, end and words, and no answer at all from a report cut short.

import { describe, expect, test } from 'bun:test';
import { junitCases } from './junit-report';

const suite = (cases: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test"><testsuite name="a.test.ts" file="a.test.ts">${cases}</testsuite></testsuites>\n`;

describe('unit · a JUnit report read test by test', () => {
  test('each test has its name, its end and the words of its own failure', () => {
    const xml = suite(`
      <testcase name="outer &lt;b&gt; &amp; &quot;q&quot; &gt; adds" classname="a.test.ts" file="a.test.ts" line="3">
        <failure type="AssertionError" message="expect(received).toBe(expected)">AssertionError: expect(received).toBe(expected)&#10;&#10;Expected: 1&#10;      at a.test.ts:6:48&#10;</failure>
      </testcase>
      <testcase name="times out" file="a.test.ts"><failure type="TimeoutError" message="test timed out" /></testcase>
      <testcase name="passes" file="a.test.ts" />
      <testcase name="todo" file="a.test.ts"><skipped message="TODO" /></testcase>
      <testcase name="second try" file="a.test.ts"><flakyFailure message="first"/></testcase>
      <testcase name="never" file="a.test.ts"><rerunFailure message="first"/><failure message="last"/></testcase>`);
    expect(junitCases(xml)?.map(({ name, outcome, text }) => [name, outcome, text])).toEqual([
      [
        'outer <b> & "q" > adds',
        'failed',
        'AssertionError: expect(received).toBe(expected)\n\nExpected: 1\n      at a.test.ts:6:48',
      ],
      ['times out', 'failed', 'TimeoutError: test timed out'],
      ['passes', 'passed', ''],
      ['todo', 'skipped', ''],
      ['second try', 'retried', ''],
      ['never', 'failed', 'first\n\nlast'],
    ]);
    expect(junitCases(xml)?.every(({ file }) => file === 'a.test.ts')).toBe(true);
  });

  test('a failure whose body is only space keeps what its message said', () => {
    const failure = '<failure type="TimeoutError" message="test timed out">\n    </failure>';
    const [one] = junitCases(suite(`<testcase name="a">${failure}</testcase>`)) ?? [];
    expect(one?.text).toBe('TimeoutError: test timed out');
  });

  test('a report of no test is one, and holds none', () => {
    expect(junitCases('<testsuites></testsuites>')).toEqual([]);
  });

  test.each([
    ['nothing was written', ''],
    ['it ends early', suite('<testcase name="a"/>').replace('</testsuites>', '')],
    ['a tag closes another', '<testsuites><testsuite></testsuites></testsuite>'],
    ['a test has no name', suite('<testcase file="a.test.ts"/>')],
    ['text stands where Bun writes none', suite('stray')],
    ['a tag stands where Bun writes none', suite('<failure/>')],
    ['a tag is a name every object has', suite('<constructor/>')],
    ['an entity is none XML has', suite('<testcase name="a &nope; b"/>')],
    ['an attribute is there twice', suite('<testcase name="a" name="b"/>')],
  ])('no answer when %s', (_, xml) => {
    expect(junitCases(xml)).toBeUndefined();
  });
});
