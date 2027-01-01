// What redaction promises of escapes in escapes: whatever up to three readers, one behind the other,
// make the value of, is found. The texts are drawn and the readers are not ours, so neither can know
// what `secret-spellings.ts` looks for.

import { describe, expect, test } from 'bun:test';
import { decodeReferences } from './html-references';
import { redactSecrets, secretBag } from './secrets';

const CONTROLS: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const ofHex = (digits: string): string => String.fromCodePoint(Number.parseInt(digits, 16));

/** Each takes a text as a lenient decoder does: what is no escape of its own stays as it is. */
const READERS: Readonly<Record<string, (text: string) => string>> = {
  address: (text) =>
    text.replace(/%u([\da-f]{4})|(?:%[\da-f]{2})+/gi, (run, unit: string | undefined) =>
      unit === undefined
        ? new TextDecoder().decode(Uint8Array.fromHex(run.replaceAll('%', '')))
        : ofHex(unit),
    ),
  html: (text) => decodeReferences(text, false),
  script: (text) =>
    text.replace(
      /\\(?:u\{([\da-f]{1,5})\}|u([\da-f]{4})|x([\da-f]{2})|([bfnrt])|([^\da-z]))/gi,
      (whole, point?: string, unit?: string, byte?: string, control?: string, sign?: string) => {
        const digits = point ?? unit ?? byte;
        if (digits !== undefined) return ofHex(digits);
        return sign ?? CONTROLS[control ?? ''] ?? whole;
      },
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
    const hex = char.charCodeAt(0).toString(16);
    return of(`\\u${hex.padStart(4, '0')}`, `\\x${hex.padStart(2, '0')}`, `\\u{${hex}}`);
  },
};

/** A value and a text it was made into: each writer escapes some characters, signs and digits too. */
function drawn(): { readonly value: string; readonly text: string; readonly names: string[] } {
  const length = 4 + below(3);
  const value = Array.from({ length }, () => of('a', ...'A4bc1xZ/%&+é"#;u\\')).join('');
  const names = Array.from({ length: 1 + below(3) }, () => of('address', 'html', 'script'));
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
  ])('%s, read by %s', (text, names) => {
    expect(names.split(', ').reduce((said, name) => READERS[name]?.(said) ?? '', text)).toBe(
      'abAxyz',
    );
    const secrets = secretBag(['KEY'], () => 'abAxyz');
    expect(redactSecrets(`k=${text}!`, secrets)).toBe('k=[redacted]!');
  });
});
