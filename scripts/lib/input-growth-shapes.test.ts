// The inputs: what a reader's own source says to try, and the characters nobody thinks to.

import { describe, expect, test } from 'bun:test';
import { attacksOf, regexSites } from './input-growth-regex';
import { alphabetOf, EVERY_PUMP, shapesFor } from './input-growth-shapes';

const attacks = (regex: RegExp) =>
  attacksOf(regex.source).map(({ prefix, pump }) => [prefix, pump]);

describe('attack strings read off a regex', () => {
  test('each unbounded repeat, behind the shortest text that reaches it', () => {
    // The heading pattern that shipped: spaces after `# ` were matched by three repeats in turn.
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
    expect(attacks(heading)).toContainEqual(['#', ' ']);
    expect(attacks(heading)).toContainEqual(['# ', ' ']);
  });

  test('what opens a match, repeated: an unanchored search starts over at each', () => {
    expect(attacks(/<!--[\s\S]*?-->/)).toContainEqual(['', '<!--']);
    expect(attacks(/<([^<>]+)>\s*$/)).toContainEqual(['<a>', ' ']);
  });

  test('a negated class takes the characters the rest of the pattern spells', () => {
    const inside = attacks(/"([^"]*);x=/).filter(([prefix]) => prefix === '"');
    expect(inside).toContainEqual(['"', ';']);
    expect(inside).not.toContainEqual(['"', '"']);
  });

  test.each([
    ['nested', /^(a+)+$/, ['', 'a']],
    ['alternatives', /^(?:ab|cd)*$/, ['', 'cd']],
    ['an open count', /x{2,}/, ['', 'x']],
    ['behind a name, a look and a boundary', /(?<k>a)(?=b)\b c+/, ['ab ', 'c']],
    ['escapes', /\x41\u0042\/\s*/, ['AB/', ' ']],
  ])('%s', (_name, regex, attack) => {
    expect(attacks(regex)).toContainEqual(attack);
  });

  // Without the `u` flag `\p{` is those two characters, so each of these compiles.
  test.each([
    ['[\\p{]+x', ['', 'p']],
    ['[\\k<]+x', ['', '<']],
    ['\\p{+x', ['p', '{']],
  ])('an escape %s never closes is its letter, and the read ends', (source, attack) => {
    expect(attacks(new RegExp(source))).toContainEqual(attack);
  });

  test('a code point past the last one is its letters, and the read ends', () => {
    // Handed over as text: a compiler refuses the literal, and `new RegExp` without `u` does not.
    expect(attacksOf('\\u{110000F}+x')).toContainEqual({ prefix: 'u{110000F', pump: '}' });
    expect(attacksOf('\\u{10ffff}+x')).toContainEqual({ prefix: '', pump: '\u{10ffff}' });
  });

  test('a pattern with no unbounded repeat has none', () => {
    expect(attacks(/^[0-9a-f]{8}-(?:a|b)?$/)).toEqual([]);
  });

  test('regex literals are found in code, and a division is not one', () => {
    const code =
      "const a = x / 2 + y / 3;\nconst b = text.replace(/a\\/[/b]+/gi, '');\nreturn /c*/.test(b);";
    expect(regexSites(code).map(({ source, flags }) => [source, flags])).toEqual([
      ['a\\/[/b]+', 'gi'],
      ['c*', ''],
    ]);
  });
});

describe('the shapes of one reader', () => {
  const source = "if (text.startsWith('<!--')) return /;\\s*q=/.test(text);\nfail('no header');";
  const alphabet = alphabetOf([source]);
  const labels = shapesFor(alphabet, { starts: ['a;'], pumps: ['zz'] }).map(({ label }) => label);

  test('spell the literals and the class members of its source, and no sentence', () => {
    expect(alphabet.words).toEqual(expect.arrayContaining(['<!--', ';', '=']));
    expect(alphabet.words).not.toContain('no header');
  });

  test('try every line terminator, wide space, NUL and lone surrogate, whatever the source', () => {
    for (const char of ['\n', '\r\n', '\u2028', '\u2029', '\u0085', '\u00a0', '\u3000', '\0']) {
      expect(EVERY_PUMP).toContain(char as (typeof EVERY_PUMP)[number]);
    }
    expect(labels).toContain('"\\u2028" × n + "x"');
    expect(labels).toContain('"\\ud800" × n + "\\u2028x"');
  });

  test('end with a character `.` refuses, which is what a fuzz without U+2028 missed', () => {
    expect(labels).toContain('" " × n + "\\u2028x"');
    expect(labels).toContain('"a;" + " " × n + "\\u2028x"');
  });

  test('put a run in front of a delimiter, so it is handed on as one part', () => {
    expect(labels).toContain('" " × n + " x;x"');
  });

  test('try a row pump behind each start', () => {
    expect(labels).toContain('"a;" + "zz" × n + "\\u2028x"');
  });

  test('are as long as asked, within a pump, and each is listed once', () => {
    const shapes = shapesFor(alphabet, { starts: ['a;'] });
    for (const shape of shapes) {
      const { length } = shape.build(5000);
      expect([shape.label, length > 4000 && length < 6000]).toEqual([shape.label, true]);
    }
    expect(new Set(shapes.map(({ label }) => label)).size).toBe(shapes.length);
  });

  test('include a table as wide as it is long', () => {
    const table = shapesFor(alphabetOf(["'|'"])).find(({ label }) => label.includes('√n, "|-"'));
    const [head = '', rule = '', ...rows] = (table?.build(10_000) ?? '').split('\n');
    expect([head.split('|').length, rule.split('|').length]).toEqual([101, 101]);
    expect(rows.length).toBeGreaterThan(4000);
  });
});
