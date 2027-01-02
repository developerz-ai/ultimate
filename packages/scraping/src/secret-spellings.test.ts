// Whoever writes a value escapes it their own way, and none may leave it readable. So the values are
// drawn, not picked, and the writers are the real ones: an address, a form, JSON, HTML, base64.

import { describe, expect, test } from 'bun:test';
import { escapeHtml } from '@ultimat3/core';
import { clamped, MAX_PAGE_ERROR_CHARS } from './rings';
import { redactSecrets, safeConsole, secretBag } from './secrets';

const AWKWARD = [...'"\'\\/&<>%+=?#@:;$!*()[]{}|^`~-_, \t\n\u00a0ßé漢🔑'];
const ORDINARY = [...'aehk2479BXZ'];
/** In neither list: what makes a value another one. */
const FOREIGN = 'Q';

/** The same draws on every run, so a value that fails here fails again. */
function* drawn(count: number): Generator<readonly [string, number]> {
  let state = 20_261_230;
  const below = (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
  for (let made = 0; made < count; made += 1) {
    const length = 4 + below(14);
    const chars = Array.from({ length }, () => {
      const from = below(3) === 0 ? ORDINARY : AWKWARD;
      return from[below(from.length)] ?? '';
    });
    // The space around a value is not part of it; that is a test of its own below.
    for (const at of [0, length - 1]) if (chars[at]?.trim() === '') chars[at] = '&';
    yield [chars.join(''), below(1_000)];
  }
}

const address = (change: (url: URL) => void): string => {
  const url = new URL('https://bob:x@shop.test/a?z=1');
  change(url);
  return url.href;
};
const asText = (value: string): string =>
  value.replace(/[&<>\u00a0]/g, (char) => (char === '\u00a0' ? '&nbsp;' : escapeHtml(char)));

/** `MARK` is where the test looks for the value, so it stays readable. */
const numbered = (value: string, write: (code: number, at: number) => string): string =>
  value === 'MARK'
    ? value
    : Array.from(value, (char, at) => write(char.codePointAt(0) ?? 0, at)).join('');

const inUnits = (text: string): string =>
  text
    .split('')
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .join('');

/** Every byte of it `%41`, and that as another address writes it. */
const inBytes = (text: string, write: (hex: string) => string): string =>
  Array.from(new TextEncoder().encode(text), (byte) =>
    write(byte.toString(16).toUpperCase().padStart(2, '0')),
  ).join('');
/** `%41` with its digits escaped once more, its sign not: `%%34%31`. A lenient reader takes it. */
const signLeft = (written: string): string =>
  written.charAt(0) + inBytes(written.slice(1), (hex) => `%${hex}`);

const WRITERS: Readonly<Record<string, (value: string) => string>> = {
  'as it is': (value) => `say ${value} twice`,
  'the query of an address': (value) => new URL(`https://shop.test/?key=${value}&z=1`).href,
  'the path of an address': (value) => new URL(`https://shop.test/in/${value}/out`).href,
  'a path that was set': (value) => address((url) => (url.pathname = `/in/${value}/out`)),
  'the password of an address': (value) => address((url) => (url.password = value)),
  'the fragment of an address': (value) => address((url) => (url.hash = `k=${value}&z`)),
  'a form': (value) => new URLSearchParams({ key: value, z: '1' }).toString(),
  encodeURIComponent: (value) => `/in?key=${encodeURIComponent(value)}&z=1`,
  encodeURI: (value) => encodeURI(`/in?key=${value}&z=1`),
  'lower-case escapes': (value) =>
    `k=${encodeURIComponent(value).replace(/%../g, (hex) => hex.toLowerCase())}&`,
  'an address in an address': (value) =>
    `/login?next=${encodeURIComponent(new URL(`https://shop.test/?key=${value}&z=1`).href)}`,
  JSON: (value) => JSON.stringify({ password: value, z: 1 }),
  'JSON in JSON': (value) => JSON.stringify({ body: JSON.stringify({ password: value }) }),
  'JSON in ASCII, its slashes escaped': (value) =>
    JSON.stringify({ password: value })
      .replaceAll('/', '\\/')
      .replace(/[\u0080-\uffff]/g, inUnits),
  'JSON in an address': (value) => `/?q=${encodeURIComponent(JSON.stringify({ password: value }))}`,
  'JSON in an attribute': (value) => `<p data-x="${escapeHtml(JSON.stringify({ k: value }))}">`,
  'text of a page': (value) => `<p>${asText(value)}</p>`,
  'an attribute': (value) => `<p title="${asText(value).replaceAll('"', '&quot;')}">`,
  escapeHtml: (value) => `<p>${escapeHtml(value)}</p>`,
  'a template with &#x27;': (value) => `<p>${escapeHtml(value).replaceAll('&#39;', '&#x27;')}</p>`,
  'HTML that numbers every character': (value) =>
    `<p>${numbered(value, (code) => `&#${String(code)};`)}</p>`,
  'HTML that numbers some, in hex': (value) =>
    `<p>${numbered(value, (code, at) => (at % 2 === 0 ? `&#X${code.toString(16).toUpperCase()};` : escapeHtml(String.fromCodePoint(code))))}</p>`,
  'HTML that numbers with zeros in front': (value) =>
    `<p>${numbered(value, (code, at) => `&#${String(code).padStart(4 + (at % 9), '0')};`)}</p>`,
  'HTML that numbers with forty zeros in front': (value) =>
    `<p>${numbered(value, (code) => `&#${String(code).padStart(43, '0')};`)}</p>`,
  'bytes with their digits escaped again, and not their signs': (value) =>
    `k=${value === 'MARK' ? value : inBytes(value, (hex) => signLeft(`%${hex}`))}&`,
  'JSON that numbers every character': (value) =>
    `"${numbered(value, (code) => inUnits(String.fromCodePoint(code)))}"`,
  'a template with &#039;': (value) => `<p>${escapeHtml(value).replaceAll('&#39;', '&#039;')}</p>`,
};

/** What an address does not escape but rewrites: a tab and a line break go, and `\\` is `/` in a path. */
const REWRITTEN = /[\t\n\\]/;

const bagOf = (value: string) => secretBag(['KEY'], () => value);
const VALUES = [
  'hunter2/with space',
  "it's-me!",
  'P@ss$1word',
  'a "b"/c',
  'DOMAIN\\user',
  'one\ntwo\tthree',
  '%2F%20&amp;-9',
  '\\\\"\\"\\x9',
];

/** THE table: every way one character is written that redaction knows, and the character. */
const SPELLINGS: readonly (readonly [written: string, char: string])[] = [
  ['é', 'é'],
  ['+', ' '],
  ['%20', ' '],
  ['%2f', '/'],
  ['%2F', '/'],
  ['%C3%A9', 'é'],
  ['%c3%A9', 'é'],
  ['%E6%BC%A2', '漢'],
  ['%F0%9F%94%91', '🔑'],
  // Java's own UTF-8, each half of the pair on its own.
  ['%ED%A0%BD%ED%B4%91', '🔑'],
  // A page of before UTF-8, and `escape()`.
  ['%E9', 'é'],
  ['%80', '€'],
  ['%u00E9', 'é'],
  ['%u6F22', '漢'],
  ['%uD83D%uDD11', '🔑'],
  ['&amp;', '&'],
  ['&amp', '&'],
  ['&AMP;', '&'],
  ['&quot;', '"'],
  ['&apos;', "'"],
  ['&nbsp;', '\u00a0'],
  ['&eacute;', 'é'],
  ['&eacute', 'é'],
  ['&percnt;', '%'],
  ['&commat;', '@'],
  ['&CounterClockwiseContourIntegral;', '∳'],
  ['&#39;', "'"],
  ['&#39', "'"],
  ['&#0000039;', "'"],
  [`&#${'0'.repeat(40)}39;`, "'"],
  ['&#x27;', "'"],
  ['&#X0027;', "'"],
  ['&#128;', '€'],
  ['&#28450;', '漢'],
  ['&#128273;', '🔑'],
  // `charCodeAt()` of a script, which numbers halves.
  ['&#55357;&#56593;', '🔑'],
  ['\\n', '\n'],
  ['\\t', '\t'],
  ['\\b', '\b'],
  ['\\f', '\f'],
  ['\\r', '\r'],
  ['\\v', '\v'],
  ['\\0', '\0'],
  // In octal, as a script that is not strict has it. `8` is no digit there, and is itself.
  ['\\47', "'"],
  ['\\101', 'A'],
  ['\\351', 'é'],
  ['\\8', '8'],
  // A letter that needs no escape, and a line that goes on in the next: nothing.
  ['\\s', 's'],
  ['\\\n', ''],
  ['\\\r\n', ''],
  ['\\\u2028', ''],
  // A style, and `CSS.escape()`: up to six digits, and a blank that ends them.
  ['\\27 ', "'"],
  ['\\e9 ', 'é'],
  ['\\e9\n', 'é'],
  ['\\e9\r\n', 'é'],
  ['\\0000E9', 'é'],
  ['\\1F511 ', '🔑'],
  ['\\b ', '\v'],
  ['\\"', '"'],
  ["\\'", "'"],
  ['\\`', '`'],
  ['\\/', '/'],
  ['\\\\', '\\'],
  ['\\u00e9', 'é'],
  ['\\u00E9', 'é'],
  ['\\ud83d\\udd11', '🔑'],
  ['\\u{e9}', 'é'],
  ['\\u{1F511}', '🔑'],
  ['\\x27', "'"],
  ['\\xe9', 'é'],
  ['\\xc3\\xa9', 'é'],
];

/** What another writer makes of a text that is escaped already. */
const AGAIN: Readonly<Record<string, (written: string) => string>> = {
  'as it is': (written) => written,
  'an address': encodeURIComponent,
  'an address in an address': (written) => encodeURIComponent(encodeURIComponent(written)),
  'an address that leaves the first sign': signLeft,
  HTML: escapeHtml,
  JSON: (written) => JSON.stringify(written).slice(1, -1),
  'JSON in HTML': (written) => escapeHtml(JSON.stringify(written).slice(1, -1)),
  'JSON in an address': (written) => encodeURIComponent(JSON.stringify(written).slice(1, -1)),
};

describe('unit · the spellings of one character', () => {
  test.each(Object.entries(AGAIN))('each of them in %s', (_, again) => {
    for (const [written, char] of SPELLINGS) {
      const secrets = bagOf(`ab${char}zy-9`);
      const text = again(`ab${written}zy-9`);
      expect(`${text} ${redactSecrets(`k=${text}!`, secrets)}`).toBe(`${text} k=[redacted]!`);
      // Cut anywhere behind its first letter, it is the beginning of the value and no more.
      for (let kept = 1; kept < text.length; kept += 1) {
        const pad = '-'.repeat(MAX_PAGE_ERROR_CHARS - 1 - kept);
        const line = { level: 'log', text: clamped(`${pad}${text}${pad}`), at: 1 } as const;
        expect(`${text} ${safeConsole([line], secrets)[0]?.text.slice(pad.length)}`).toBe(
          `${text} [redacted]…`,
        );
      }
      // The first and the last of a value as well, but for a space: that is no part of it.
      if (char.trim() === '') continue;
      for (const value of [`${char}zy-9`, `zy-9${char}`]) {
        const whole = again(value.replace(char, () => written));
        expect(redactSecrets(`k=${whole}!`, bagOf(value))).toBe('k=[redacted]!');
      }
    }
  });
});

describe('unit · a value is found however it was written', () => {
  test.each(Object.entries(WRITERS))('%s', (name, write) => {
    const [before = '', after = ''] = write('MARK').split('MARK');
    const all = [...VALUES.map((value) => [value, 3] as const), ...drawn(150)];
    for (const [value, at] of all) {
      if (/address|path/.test(name) && REWRITTEN.test(value)) continue;
      const secrets = bagOf(value);
      const text = write(value);
      const said = JSON.stringify([value, text]);
      expect(`${said} ${redactSecrets(text, secrets)}`).toBe(`${said} ${before}[redacted]${after}`);

      // Held to its cap somewhere inside the value, it keeps none of its characters: at most the
      // escape of the first one, itself cut in half.
      const kept = 1 + (at % (text.length - before.length - after.length));
      const pad = '-'.repeat(MAX_PAGE_ERROR_CHARS - 1 - before.length - kept);
      const cut = clamped(`${pad}${text}${'-'.repeat(20)}`);
      const line = safeConsole([{ level: 'log', text: cut, at: 1 }], secrets)[0]?.text ?? '';
      const shown = line.replace(/(?:\[redacted\])?…$/, '');
      const beyond = shown.startsWith(pad + before) ? shown.slice(pad.length + before.length) : '';
      expect(`${said} ${beyond}`).toMatch(
        / (?:(?:%(?:25)?[\da-f]{0,2}){1,4}|\\*&[#\w]*|\\+\w*)?$/i,
      );
      expect((pad + before).startsWith(shown) || beyond !== '').toBe(true);

      // One character away it is another value, and nobody's secret.
      const chars = [...value];
      chars[Math.floor(chars.length / 2)] = FOREIGN;
      const other = write(chars.join(''));
      expect(redactSecrets(other, secrets)).toBe(other);
    }
  });

  test('in base64, wherever it stands in what was encoded, by either alphabet', () => {
    const encoded = (text: string): string =>
      btoa(
        Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(''),
      );
    for (const [value] of [...VALUES.map((each) => [each] as const), ...drawn(150)]) {
      for (const [user, rest] of [
        ['', ''],
        ['b:', ''],
        ['bo:', '&z'],
        ['bob:', '"}'],
      ] as const) {
        const whole = encoded(`${user}${value}${rest}`);
        for (const text of [whole, whole.replaceAll('+', '-').replaceAll('/', '_')]) {
          const safe = redactSecrets(`Basic ${text}`, bagOf(value));
          const [head = '', tail = '', more] = safe.slice('Basic '.length).split('[redacted]');
          expect(more, `${JSON.stringify(value)} in ${text}`).toBeUndefined();
          expect(safe).toContain('[redacted]');
          // What is left has room for its neighbours and no bit of the value.
          expect(head.length).toBeLessThanOrEqual(Math.floor((user.length * 8) / 6));
          expect(tail.replaceAll('=', '').length).toBeLessThanOrEqual(
            Math.ceil((rest.length * 8) / 6),
          );
        }
      }
    }
  });

  test('a line break at the end of a value, as a file gives it, hides nothing', () => {
    const secrets = bagOf('hunter2-long\n');
    for (const text of ['k=hunter2-long', 'k=hunter2-long&z=1', '{"k":"hunter2-long\\n"}']) {
      expect(redactSecrets(text, secrets)).toBe(text.replace('hunter2-long', '[redacted]'));
    }
  });

  test('a letter keeps its case, and a longer word around the value is no escape of it', () => {
    const secrets = bagOf('Straße-1');
    for (const text of ['straße-1', 'STRASSE-1', 'Strase-1', 'Straße 1']) {
      expect(redactSecrets(text, secrets)).toBe(text);
    }
    expect(redactSecrets('Stra%c3%9Fe%2D1', secrets)).toBe('[redacted]');
  });

  // The text was cut or joined inside another character: its bytes stood in for the value's last one.
  test.each(['%80', '%BF%BF', '%C3', '%E6%BC', '%F0%9F%94', '%FF', '%zz', '%'])(
    'a stray %p beside a value hides nothing of it',
    (stray) => {
      for (const value of ['café-42', 'caf\u00e9', 'pass漢', 'key-🔑']) {
        const secrets = bagOf(value);
        const written = encodeURIComponent(value);
        for (const text of [
          `${written}${stray}`,
          `${stray}${written}`,
          `${stray}${written}${stray}`,
        ]) {
          expect(redactSecrets(text, secrets)).toBe(text.replace(written, '[redacted]'));
        }
      }
    },
  );

  test('a value of hex digits behind a percent sign, as it is and encoded', () => {
    const secrets = bagOf('cafe-é-42');
    for (const text of ['100%cafe-é-42', '100%cafe-%C3%A9-42', '100%cafe-%c3%a9-42']) {
      expect(redactSecrets(text, secrets)).toBe('100%[redacted]');
    }
  });

  test('a text made to be read again and again is read once', () => {
    // Each of these made a pattern with a choice per character try 2^n ways to fail.
    const slashes = bagOf(`${'\\'.repeat(60)}x`);
    const quotes = bagOf(`${'\\"'.repeat(40)}x`);
    const amps = bagOf(`${'&amp;'.repeat(30)}x`);
    const text = `${'\\'.repeat(400)}${'\\\\"'.repeat(200)}${'&amp;'.repeat(200)}${'%25'.repeat(200)}`;
    for (const secrets of [slashes, quotes, amps]) expect(redactSecrets(text, secrets)).toBe(text);
  });
});
