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

  test('an ordinary failure is told as it was printed', () => {
    const output = 'src/a.test.ts:\nExpected: 1\nReceived: 2\n(fail) a > one [2ms]';
    expect(issueFailures(output)).toEqual([
      { file: 'src/a.test.ts', test: 'a > one', excerpt: 'Expected: 1\nReceived: 2' },
    ]);
  });

  test('a finding keeps its words, without the password of a URL in them', () => {
    const finding = {
      code: 'X_A',
      cause: `no token: ${URL_WITH_ONE}`,
      fix: `psql ${URL_WITH_ONE}`,
    };
    expect(issueFinding(finding)).toEqual({
      code: 'X_A',
      cause: 'no token: postgres://app:[redacted]@db.test/a',
      fix: 'psql postgres://app:[redacted]@db.test/a',
    });
  });
});
