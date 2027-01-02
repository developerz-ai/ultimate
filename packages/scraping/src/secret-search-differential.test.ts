// The fast search finds what the slow one does (`secret-search-reference-fixture.ts`, as 33.6.0
// shipped it): speed is never paid for with a spelling. The texts are drawn, half of them around a
// value that stands there in some writing, so that both have something to find.

import { describe, expect, test } from 'bun:test';
import type { Needle, Stretch } from './secret-search';
import { finderOf, needlesOf } from './secret-search';
import { referenceFinderOf } from './secret-search-reference-fixture';
import { opens, spellingsIn } from './secret-spellings';
import { referenceSpellingsIn } from './secret-spellings-reference-fixture';

/** The same draws on every run, so a text that fails here fails again. */
const draws = (seed: number) => {
  let state = seed;
  const below = (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  const of = <T>(from: readonly [T, ...T[]]): T => from[below(from.length)] ?? from[0];
  return { below, of };
};

const hex = (code: number, length: number): string => code.toString(16).padStart(length, '0');
const inBytes = (char: string, sign: string): string =>
  new TextEncoder().encode(char).toHex().replace(/../g, `${sign}$&`);

/** Every kind of sign there is, each way it is written. A writer may escape what is an escape already. */
const WRITERS = [
  (char: string) => inBytes(char, '%'),
  (char: string) => inBytes(char, '%').toUpperCase(),
  (char: string) => `%u${hex(char.charCodeAt(0), 4)}`,
  (char: string) => inBytes(char, '\\x'),
  (char: string) => `\\u${hex(char.charCodeAt(0), 4)}`,
  (char: string) => `\\u{${hex(char.charCodeAt(0), 1)}}`,
  (char: string) => `\\${char.charCodeAt(0).toString(8)}`,
  (char: string) => `\\${hex(char.charCodeAt(0), 1)} `,
  (char: string) => `\\${char}`,
  (char: string) => `\\\n${char}`,
  (char: string) => `&#${String(char.charCodeAt(0))};`,
  (char: string) => `&#${String(char.charCodeAt(0)).padStart(7, '0')}`,
  (char: string) => `&#x${hex(char.charCodeAt(0), 1)};`,
  (char: string) => ({ '&': '&amp;', '"': '&quot;', '%': '&percnt;', é: '&eacute' })[char] ?? char,
  (char: string) => (char === ' ' ? '+' : char),
] as const;

/** What stands between: signs that begin nothing, halves of escapes, line ends, letters of a value. */
const NOISE = [
  ...[
    '%',
    '&',
    '\\',
    '+',
    '#',
    ';',
    '{',
    '}',
    'u',
    'x',
    ' ',
    '\n',
    '\r',
    '\r\n',
    '\u2028',
    'é',
    '=',
  ],
  ...[
    '%2',
    '%C3',
    '%A9',
    '%F0%9F',
    '%25',
    '%%34%31',
    '&#',
    '&#x',
    '&#0',
    '&am',
    '&amp;',
    '&#3%39;',
  ],
  ...[
    '\\u',
    '\\u00',
    '\\u{',
    '\\x',
    '\\xC3',
    '\\\\',
    '\\"',
    '\\e9\r\n',
    '\\4',
    '&amp;#',
    '%5Cu00',
    '🔑',
  ],
  ...['a', 'b', 'ab', '4', '1', '41', '0', 'e9', 'c', 'YWI', 'Zj', 'aGk='],
] as const;

const VALUES = [
  ['abab', 'ab c&d'],
  ['hunter2/with space', "it's-me! é"],
  ['%41b%2Fc', 'DOMAIN\\user'],
  ['aaaaaaaaaaaa', 'a"b"\\c'],
  ['41café🔑', 'eyJhbGciOiJIUzI1NiJ9', 'a&amp;b+c'],
] as const;

const keysOf = (spellings: ReturnType<ReturnType<typeof spellingsIn>>): readonly string[] =>
  spellings.map(({ text, to, cut }) => JSON.stringify([text, to, cut === true]));
/** One inside a wider one is not missed: what is replaced is what they cover together. */
const covers = (found: readonly Stretch[], { from, to }: Stretch): boolean =>
  found.some((stretch) => stretch.from <= from && to <= stretch.to);

/** A text of a few pieces, some of them a value, each character of it written one way or another. */
function drawn({ below, of }: ReturnType<typeof draws>, values: readonly string[]): string {
  const written = (text: string): string => {
    const odds = below(4);
    return Array.from(text, (char) => (below(3) < odds ? of(WRITERS)(char) : char)).join('');
  };
  let text = '';
  for (let pieces = 1 + below(9); pieces > 0; pieces -= 1) {
    const value = values[below(values.length)] ?? '';
    const piece = [value, btoa(unescape(encodeURIComponent(`${'~'.repeat(below(4))}${value}?`)))];
    text += below(4) === 0 ? written(piece[below(3) === 0 ? 1 : 0] ?? '') : of(NOISE);
  }
  for (let again = below(3); again > 0; again -= 1) text = written(text);
  return text.slice(0, 400);
}

describe('unit · the fast search and the slow one', () => {
  test('every spelling the slow reading knows at a place is known there', () => {
    const draw = draws(20_270_102);
    let places = 0;
    for (let made = 0; made < 800; made += 1) {
      const text = drawn(draw, VALUES[made % VALUES.length] ?? []);
      const [fast, slow] = [spellingsIn(text), referenceSpellingsIn(text)];
      for (let at = 0; at < text.length; at += 1) {
        if (!opens(text.charCodeAt(at))) continue;
        places += 1;
        const known = new Set(keysOf(fast(at)));
        const lost = keysOf(slow(at)).filter((said) => !known.has(said));
        if (lost.length > 0)
          expect(`${JSON.stringify(text)} at ${String(at)}: ${lost.join()}`).toBe('');
      }
    }
    expect(places).toBeGreaterThan(8_000);
  });

  test.each(VALUES.map((values) => [values.join(' · '), values] as const))(
    'each stretch of %s is found, in a whole text and in a cut one',
    (_, values) => {
      const draw = draws(20_270_103);
      const needles: readonly Needle[] = values.flatMap((value) => needlesOf(value, 4));
      const [fast, slow] = [finderOf(needles), referenceFinderOf(needles)];
      let stretches = 0;
      for (let made = 0; made < 400; made += 1) {
        const text = drawn(draw, values);
        for (const cut of [false, true]) {
          const found = fast(text, cut);
          const expected = slow(text, cut);
          stretches += expected.length;
          const lost = expected.filter((stretch) => !covers(found, stretch));
          if (lost.length > 0) {
            expect(`${JSON.stringify(text)}, cut: ${String(cut)}: ${JSON.stringify(lost)}`).toBe(
              '',
            );
          }
        }
      }
      expect(stretches).toBeGreaterThan(400);
    },
  );
});
