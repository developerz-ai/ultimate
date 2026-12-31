// What an issue is told of a run: no credential the run printed, and still every test that failed.

import { afterAll, describe, expect, test } from 'bun:test';
import { tempTrees } from '../../packages/testing/src/temp-tree';
import { issueFailures as failuresIn, issueFinding, issueTail } from './issue-text';

const trees = tempTrees();
afterAll(() => trees.dispose());
/** The tree the run was of. */
const root = await trees.make('issue-text-');
for (const file of ['a', 'b']) await Bun.write(`${root}/src/${file}.test.ts`, '');
const issueFailures = (output: string) => failuresIn(output, root);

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

  test('a value one file left open hides nothing of the next file, and stays hidden itself', () => {
    const output = [
      '::group::src/a.test.ts:',
      `API_KEY="${SECRET}`,
      `more of ${SECRET}`,
      '(fail) a > one [2ms]',
      '::endgroup::',
      '::group::src/b.test.ts:',
      'Expected: 1',
      `at ${URL_WITH_ONE}`,
      '(fail) b > two [2ms]',
    ].join('\n');
    const failed = issueFailures(output);
    expect(failed.map((one) => one.file)).toEqual(['src/a.test.ts', 'src/b.test.ts']);
    expect(failed[1]?.excerpt).toBe('Expected: 1\nat postgres://app:[redacted]@db.test/a');
    expect(JSON.stringify(failed)).not.toContain(SECRET);
  });

  // A credential of several lines, one of which reads like the header of a test file.
  test('a line of the value that reads like a header does not end it, and names no file of the tree', () => {
    const output = [
      'src/a.test.ts:',
      'API_KEY="first line',
      'src/nowhere.test.ts:',
      `second ${SECRET}`,
      '(fail) a > one [2ms]',
      'src/b.test.ts:',
      'Expected: 1',
      '(fail) b > two [2ms]',
    ].join('\n');
    const failed = issueFailures(output);
    expect(JSON.stringify(failed)).not.toContain(SECRET);
    expect(failed.map((one) => one.test)).toEqual(['a > one', 'b > two']);
    expect(failed[1]?.excerpt).toBe('Expected: 1');
  });

  // A test that runs tests prints the headers of files of its own.
  test('a failure is filed under the file it is in, with the lines above a header that names none', () => {
    const output = 'src/a.test.ts:\nExpected: 1\nsrc/nowhere.test.ts:\nReceived: 2\n(fail) a > one';
    expect(issueFailures(output)).toEqual([
      {
        file: 'src/a.test.ts',
        test: 'a > one',
        excerpt: 'Expected: 1\nsrc/nowhere.test.ts:\nReceived: 2',
      },
    ]);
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
