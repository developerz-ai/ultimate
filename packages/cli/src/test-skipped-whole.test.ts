// The one shape a live suite without its service leaves no trace in: a skipped describe whose body
// returns first. It reads as skipped; a file with nothing past that line is still an empty one.

import { describe, expect, test } from 'bun:test';
import { skipsItselfWhole } from './test-skipped-whole';

const URL = "const url = Bun.env['TEST_S3_URL'];\n";
const over = (body: string): string =>
  `${URL}describe.skipIf(url === undefined)('live', () => {\n${body}\n});\n`;
const EARLY = '  if (url === undefined) return;';

describe('skipsItselfWhole', () => {
  test.each([
    ['a test past the return', over(`${EARLY}\n  test('reads', () => {});`)],
    ['the return in braces', over("  if (!url) {\n    return;\n  }\n  it('reads', () => {});")],
    ['no semicolon anywhere', over("  if (!url) return\n  const disk = open(url)\n  test('a', f)")],
    [
      'a shared suite',
      over(`${EARLY}\n  const disk = open(url);\n  behavesLike(suite, () => disk);`),
    ],
    ['an app’s own helper', over(`${EARLY}\n  afterAll(() => close());\n  conformance(url);`)],
    ['tests in a loop', over(`${EARLY}\n  for (const one of cases) {\n    test(one, run);\n  }`)],
    [
      'a typed name first',
      over(`${EARLY}\n  dbTest.each([1])('a', run);`).replace("'live'", 'name(1)'),
    ],
    [
      'a describe with a name',
      `${URL}const live = url ? describe : describe.skip;\nlive('a', () => {\n${EARLY}\n  test('b', f);\n});\n`,
    ],
    [
      'a name for skipIf',
      `${URL}const live = describe.skipIf(!url);\nlive('a', () => {\n${EARLY}\n  test('b', f);\n});\n`,
    ],
    [
      'a function and options',
      `${URL}describe.if(!!url)('a', function () {\n${EARLY}\n  test('b', f);\n}, { timeout: 5 });\n`,
    ],
  ])('is true of %s', (_what, source) => {
    expect(skipsItselfWhole(source)).toBe(true);
  });

  test.each([
    ['nothing in the file', 'export const helper = 1;\n'],
    ['a body with nothing in it', over('')],
    ['a return with nothing past it', over(EARLY)],
    [
      'only a hook past it',
      over(`${EARLY}\n  const disk = open(url);\n  afterAll(() => {\n    release();\n  });`),
    ],
    ['its tests in a comment', over(`${EARLY}\n  // test('reads', () => {});`)],
    ['its tests in a string', over(`${EARLY}\n  const text = "test('reads')";`)],
    ['no early return: the helper registered nothing', over('  conformance(url);')],
    [
      'a return inside a hook only',
      over('  afterAll(() => {\n    if (!url) return;\n    release();\n  });'),
    ],
    [
      'a block that does more than return',
      over('  if (!url) {\n    warn();\n  }\n  conformance(url);'),
    ],
    [
      'a describe that says nothing of a skip',
      `${URL}describe('a', () => {\n${EARLY}\n  test('b', f);\n});\n`,
    ],
    [
      'another object’s skipIf',
      `suite.describe.skipIf(1)('a', () => {\n${EARLY}\n  test('b', f);\n});\n`,
    ],
  ])('is false of %s', (_what, source) => {
    expect(skipsItselfWhole(source)).toBe(false);
  });

  test('ends on input that never closes', () => {
    for (const source of [
      'describe.skipIf(',
      'describe.skipIf(a)(',
      'describe.skipIf(a)(b, () => {',
    ]) {
      expect(skipsItselfWhole(source)).toBe(false);
      expect(skipsItselfWhole(source.repeat(200))).toBe(false);
    }
    expect(skipsItselfWhole(`const a = describe.skip${' '.repeat(100_000)}`)).toBe(false);
  });
});
