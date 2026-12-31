// What an issue is told of a run: no credential the run printed, and still every test that failed.

import { describe, expect, test } from 'bun:test';
import { issueFailures, issueFinding, issueTail } from './issue-text';

const SECRET = 'hunter2-long';
const URL_WITH_ONE = `postgres://app:${SECRET}@db.test/a`;

describe('unit · what an issue is told of a run', () => {
  test('the end is cut out of the whole: a secret that began above it is gone too', () => {
    const output = `API_KEY="first line\nsecond ${SECRET}"\nlast`;
    expect(issueTail(output, 2)).not.toContain(SECRET);
    expect(issueTail(`one\ntwo ${URL_WITH_ONE}\nthree`, 2)).toBe(
      'two postgres://app:[redacted]@db.test/a\nthree',
    );
  });

  test('a secret left open hides the lines below it, never which tests failed', () => {
    const output = `src/a.test.ts:\nAPI_KEY="${SECRET}\n(fail) a > one [2ms]\nExpected: 1\n(fail) a > a token: is read [1ms]`;
    const failed = issueFailures(output);
    expect(failed.map(({ file, test: name }) => `${file} > ${name}`)).toEqual([
      'src/a.test.ts > a > one',
      'src/a.test.ts > a > a token: is read',
    ]);
    expect(JSON.stringify(failed)).not.toContain(SECRET);
  });

  // Cut at each file's header, the lines below it stood in a text of their own, with no name in front.
  test('a line of a secret that reads like the header of a test file does not end it', () => {
    const output = `src/a.test.ts:\nAPI_KEY="first line\nsrc/b.test.ts:\nsecond ${SECRET}"\n(fail) a > one [2ms]`;
    const failed = issueFailures(output);
    expect(failed.map((one) => one.test)).toEqual(['a > one']);
    expect(JSON.stringify(failed)).not.toContain(SECRET);
  });

  test('an ordinary failure is told as it was printed', () => {
    const output = 'src/a.test.ts:\nExpected: 1\nReceived: 2\n(fail) a > one [2ms]';
    expect(issueFailures(output)).toEqual([
      { file: 'src/a.test.ts', test: 'a > one', excerpt: 'Expected: 1\nReceived: 2' },
    ]);
  });

  test('every field of a finding is cut as output is: a check quotes what a run printed', () => {
    const quoted = `exited 1: API_TOKEN=${SECRET}`;
    const shown = issueFinding({
      code: 'X_A',
      cause: quoted,
      fix: `API_TOKEN=${SECRET} x test unit`,
    });
    expect(shown).toEqual({
      code: 'X_A',
      cause: 'exited 1: API_TOKEN=[redacted]',
      fix: 'API_TOKEN=[redacted]',
    });
    expect(issueFinding({ code: 'X_A', cause: `at ${URL_WITH_ONE}`, fix: 'x test unit' })).toEqual({
      code: 'X_A',
      cause: 'at postgres://app:[redacted]@db.test/a',
      fix: 'x test unit',
    });
  });

  test('a title and a file are names to search for, and lose what is known to be a secret', () => {
    const before = process.env['ISSUE_TEXT_TOKEN'];
    process.env['ISSUE_TEXT_TOKEN'] = SECRET;
    try {
      const output = `src/a.test.ts:\n(fail) a > sends ${SECRET} [2ms]\n(fail) a > id-token: write [1ms]`;
      expect(issueFailures(output).map((one) => one.test)).toEqual([
        'a > sends [redacted]',
        'a > id-token: write',
      ]);
      const files = [`src/${SECRET}.test.ts`, 'src/id-token.test.ts', `${URL_WITH_ONE}.test.ts`];
      const named = files.map((file) => `${file}:\n(fail) a > one [2ms]`).join('\n');
      expect(issueFailures(named).map((one) => one.file)).toEqual([
        'src/[redacted].test.ts',
        'src/id-token.test.ts',
        'postgres://app:[redacted]@db.test/a.test.ts',
      ]);
    } finally {
      if (before === undefined) delete process.env['ISSUE_TEXT_TOKEN'];
      else process.env['ISSUE_TEXT_TOKEN'] = before;
    }
  });
});
