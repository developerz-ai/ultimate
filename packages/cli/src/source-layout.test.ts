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
    ['a value', WRITTEN.replace("id: 'dev'", "id: 'ada'")],
    ['a comment', WRITTEN.replace('// Who asks.', '// Who asks. Ours: keep.')],
    ['a line', WRITTEN.replace('  return', '  audit(request);\n  return')],
  ])('%s of the author’s makes it theirs', (_name, now) => {
    expect(onlyRestyled(now, WRITTEN)).toBe(false);
  });
});
