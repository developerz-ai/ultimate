// The reader behind `untranslated-string` on input nobody meant: it answers, forward only, whatever
// is left open. What it reports of a page is `guard-untranslated-string.test.ts`.

import { describe, expect, test } from 'bun:test';
import { typedStrings } from './guard-untranslated-string-scan';

const texts = (source: string): readonly string[] =>
  typedStrings(source).map(({ text }) => text.trim());

describe('unit · the strings a page types', () => {
  test('nested templates, elements and braces each close their own', () => {
    expect(
      texts(
        `const a = <p>{\`x \${b ? \`y \${<i>deep one</i>}\` : 'z'} w\`}<b>{c ?? 'then this'}</b> end</p>;`,
      ),
    ).toEqual(['deep one', 'x \u2026 w', 'then this', 'end']);
  });

  test('an apostrophe in text opens no string', () => {
    expect(texts("const a = <p>it's {'fine'}, isn't it</p>; const b = <p>{'next'}</p>;")).toEqual([
      "it's",
      'fine',
      ", isn't it",
      'next',
    ]);
  });

  test('a tag that never closes answers nothing, and what follows it is still read', () => {
    expect(texts("const a = <T>(b: T) => b; const c = <p>{'kept'}</p>;")).toEqual(['kept']);
    expect(texts("const a = <p>{'lost'}</b>;")).toEqual([]);
  });

  // Every index moves forward: 200 KB of each opener, never closed, is done in seconds at the most.
  test.each([
    '= <a>',
    '= <a>{',
    '= <a b="',
    '= <a>x{y ? ',
    '`${',
    "= '",
    '= /[ ',
    '/* ',
    '<',
    '{',
    '= <T>(a) => ',
  ])('unterminated %j', (open) => {
    expect(typedStrings(open.repeat(Math.ceil(200_000 / open.length)))).toEqual([]);
  });
});
