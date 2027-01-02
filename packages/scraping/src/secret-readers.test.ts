// What redaction promises of escapes in escapes: whatever up to three readers, one behind the other,
// make the value of, is found. The texts are drawn and the readers are not ours, so neither can know
// what `secret-spellings.ts` looks for.

import { describe, expect, test } from 'bun:test';
import { decodeReferences } from './html-references';
import { redactSecrets, secretBag } from './secrets';

/** What JavaScript calls its single escape characters, signs left out. */
const CONTROLS: Readonly<Record<string, string>> = {
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};
const ofHex = (digits: string): string => {
  const point = Number.parseInt(digits, 16);
  return point > 0x10_ffff ? '\uFFFD' : String.fromCodePoint(point);
};

/** Each takes a text as a lenient decoder does: what is no escape of its own stays as it is. */
const READERS: Readonly<Record<string, (text: string) => string>> = {
  address: (text) =>
    text.replace(/%u([\da-f]{4})|(?:%[\da-f]{2})+/gi, (run, unit: string | undefined) =>
      unit === undefined
        ? new TextDecoder().decode(Uint8Array.fromHex(run.replaceAll('%', '')))
        : ofHex(unit),
    ),
  html: (text) => decodeReferences(text, false),
  // Every escape of a string that is not strict, in the order of the language's grammar.
  script: (text) =>
    text.replace(
      /\\(?:u\{([\da-fA-F]{1,5})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|(\r\n|[\n\r\u2028\u2029])|([^ux]))/g,
      (
        _whole,
        point?: string,
        unit?: string,
        byte?: string,
        octal?: string,
        lineEnd?: string,
        char = '',
      ) => {
        const digits = point ?? unit ?? byte;
        if (digits !== undefined) return ofHex(digits);
        if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8));
        return lineEnd === undefined ? (CONTROLS[char] ?? char) : '';
      },
    ),
  // CSS has one more than a script, and it is the last to read: what it is made of is no escape.
  style: (text) =>
    text.replace(
      /\\(?:([\da-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\n)|([^\da-fA-F]))/g,
      (_whole, digits?: string, lineEnd?: string, char = '') =>
        digits === undefined ? (lineEnd === undefined ? char : '') : ofHex(digits),
    ),
};

/** The same draws on every run, so a text that fails here fails again. */
const draws = (seed: number) => {
  let state = seed;
  const below = (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  const of = <T>(...from: readonly [T, ...T[]]): T => from[below(from.length)] ?? from[0];
  return { below, of };
};
const { below, of } = draws(20_270_101);

const WRITERS: Readonly<Record<string, (char: string) => string>> = {
  address: (char) =>
    of(
      `%u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      new TextEncoder().encode(char).toHex().replace(/../g, '%$&'),
    ),
  html: (char) => {
    const code = char.charCodeAt(0);
    const named = { '&': '&amp;', '%': '&percnt;', '#': '&num;', é: '&eacute;' }[char];
    return of(
      named ?? `&#${String(code)};`,
      `&#${String(code).padStart(below(9), '0')};`,
      `&#x${code.toString(16)};`,
    );
  },
  script: (char) => {
    const code = char.charCodeAt(0);
    const hex = code.toString(16);
    return of(
      `\\u${hex.padStart(4, '0')}`,
      `\\x${hex.padStart(2, '0')}`,
      `\\u{${hex}}`,
      `\\${code.toString(8).padStart(3, '0')}`,
      /[\dbux]/.test(char) ? `\\u{${hex}}` : `\\${char}`,
    );
  },
  style: (char) => {
    const hex = char.charCodeAt(0).toString(16);
    return of(`\\${hex} `, `\\${hex.padStart(6, '0')}`);
  },
};

/** A value and a text it was made into: each writer escapes some characters, signs and digits too. */
function drawn(): { readonly value: string; readonly text: string; readonly names: string[] } {
  const length = 4 + below(3);
  const value = Array.from({ length }, () => of('a', ...'A4bc1xZ/%&+é"#;u\\')).join('');
  const names = [
    of('address', 'html', 'script', 'style'),
    ...Array.from({ length: below(3) }, () => of('address', 'html', 'script')),
  ];
  let text = value;
  for (const name of names) {
    const odds = 1 + below(3);
    const write = WRITERS[name];
    text = Array.from(text, (char) => (below(3) < odds ? write?.(char) : char)).join('');
  }
  return { value, text, names: names.reverse() };
}

describe('unit · escapes in escapes', () => {
  test('what three readers one behind the other make the value of is found', () => {
    let read = 0;
    for (let made = 0; made < 4_000; made += 1) {
      const { value, text, names } = drawn();
      const around = (inner: string): string => `k= ${inner} !`;
      const end = names.reduce((said, name) => READERS[name]?.(said) ?? '', around(text));
      // A sign left as it was made another escape of what is behind it: another value.
      if (end !== around(value)) continue;
      read += 1;
      const said = `${names.join(', ')}: ${text} is ${value}`;
      const secrets = secretBag(['KEY'], () => value);
      expect(`${said} ${redactSecrets(around(text), secrets)}`).toBe(
        `${said} ${around('[redacted]')}`,
      );
    }
    expect(read).toBeGreaterThan(3_000);
  });

  // One of them in every place an escape has: its sign, its mark, its first digit and its last.
  test.each([
    ['ab%%34%31xyz', 'address, address'],
    ['ab%4%31xyz', 'address, address'],
    ['ab%&#52;1xyz', 'html, address'],
    ['ab\\%75%30%30%34%31xyz', 'address, script'],
    ['ab\\u004%31xyz', 'address, script'],
    ['ab&#6%35;xyz', 'address, html'],
    ['ab&\\x2365;xyz', 'script, html'],
    ['ab%\\u003&#52;1xyz', 'html, script, address'],
    ['ab\\1%301xyz', 'address, script'],
    ['ab\\0000&#52;1xyz', 'html, style'],
  ])('%s, read by %s', (text, names) => {
    expect(names.split(', ').reduce((said, name) => READERS[name]?.(said) ?? '', text)).toBe(
      'abAxyz',
    );
    const secrets = secretBag(['KEY'], () => 'abAxyz');
    expect(redactSecrets(`k=${text}!`, secrets)).toBe('k=[redacted]!');
  });

  // All that a script's own grammar lists, and a style's, each inside a value that it may stand in.
  test.each([
    ...Object.entries(CONTROLS).map(([name, control]) => ['script', `\\${name}`, control] as const),
    ['script', '\\0', '\0'],
    ['script', '\\7', '\x07'],
    ['script', '\\47', "'"],
    ['script', '\\477', "'7"],
    ['script', '\\101', 'A'],
    ['script', '\\1018', 'A8'],
    ['script', '\\9', '9'],
    ['script', '\\q', 'q'],
    ['script', '\\N', 'N'],
    ['script', "\\'", "'"],
    ['script', '\\\n', ''],
    ['script', '\\\r\n', ''],
    ['script', '\\\r', ''],
    ['script', '\\\u2028', ''],
    ['script', '\\\u2029', ''],
    // As a key on more than one line is written in a script.
    ['script', '\\n\\\n', '\n'],
    ['script', '\\\n\\\n\\x41', 'A'],
    ['style', '\\b ', '\v'],
    ['style', '\\41 ', 'A'],
    ['style', '\\41\t', 'A'],
    ['style', '\\000041', 'A'],
    ['style', '\\0000411', 'A1'],
    ['style', '\\/', '/'],
    ['style', '\\\n', ''],
  ] as const)('a %s has %j', (reader, written, char) => {
    const text = `secret${written}-zz`;
    const value = `secret${char}-zz`;
    expect(READERS[reader]?.(text)).toBe(value);
    const secrets = secretBag(['KEY'], () => value);
    expect(redactSecrets(`k=${text}!`, secrets)).toBe('k=[redacted]!');
  });
});
