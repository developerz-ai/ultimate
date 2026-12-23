// "Is this still the file `x new` wrote" decides an overwrite and a delete, so both halves count: a
// formatter's choices never make a file the author's, and any word of the author's does.

import { describe, expect, test } from 'bun:test';
import { onlyRestyled } from './source-layout';

const WRITTEN = `// Who asks.
export const actorOf = (request) => {
  const names: { readonly id: string }[] = [{ id: 'dev' }];
  return pick(names, 'dev');
};
`;

describe('unit · a restyled file is the one that was written', () => {
  test.each([
    ['tabs and double quotes', WRITTEN.replaceAll("'", '"').replaceAll('  ', '\t'), WRITTEN],
    [
      'no semicolons, bare arrow',
      WRITTEN.replaceAll(';', '').replace('(request)', 'request'),
      WRITTEN,
    ],
    [
      'wrapped',
      WRITTEN.replace("pick(names, 'dev')", "pick(\n    names,\n    'dev',\n  )"),
      WRITTEN,
    ],
    [
      'a conditional body, wrapped',
      `${WRITTEN}const kind = { of: (id) => id === 'dev' ? 1\n : 2 };\n`,
      `${WRITTEN}const kind = { of: (id) => (id === 'dev' ? 1 : 2) };\n`,
    ],
    ['CRLF', WRITTEN.replaceAll('\n', '\r\n'), WRITTEN],
  ])('%s', (_name, now, written) => {
    expect(now).not.toBe(written);
    expect(onlyRestyled(now, written)).toBe(true);
  });

  test('a pair of parentheses that means something is a word of the author’s', () => {
    expect(onlyRestyled('f(() => a, b);', 'f(() => (a, b));')).toBe(false);
    expect(onlyRestyled('x = a + b * c;', 'x = (a + b) * c;')).toBe(false);
  });

  test.each([
    ['a string', 'const label = "a b";', 'const label = "ab";'],
    ['a semicolon in a string', "const rule = 'a;b';", "const rule = 'ab';"],
    ['a quote in a string', `const said = "a 'b'";`, `const said = 'a "b"';`],
    ['a template', 'const text = `a\n  b`;', 'const text = `a b`;'],
    ['a regular expression', 'const rule = /a b/;', 'const rule = /ab/;'],
  ])('the text inside %s is the author’s, spaces included', (_name, now, written) => {
    expect(onlyRestyled(now, written)).toBe(false);
  });

  test('what is a formatter’s choice around a literal stays one', () => {
    const written = "const all = [`a\nb  c`, /x y/g, 'd e'];\n// don't\nf(a / 2, b / 'g h');\n";
    const now =
      'const all = [\r\n\t`a\r\nb  c`,\r\n\t/x y/g,\r\n\t"d e",\r\n]\r\n// don\'t\r\nf(a/2, b/"g h")\r\n';
    expect(onlyRestyled(now, written)).toBe(true);
  });

  test.each([
    ['a value', WRITTEN.replace("id: 'dev'", "id: 'ada'")],
    ['a comment', WRITTEN.replace('// Who asks.', '// Who asks. Ours: keep.')],
    ['a line', WRITTEN.replace('  return', '  audit(request);\n  return')],
  ])('%s of the author’s makes it theirs', (_name, now) => {
    expect(onlyRestyled(now, WRITTEN)).toBe(false);
  });
});
