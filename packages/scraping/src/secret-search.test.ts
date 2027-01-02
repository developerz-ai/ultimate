// WHERE a value stands in a text, and that looking for it costs the length of the text. Which ways
// of writing a character are known is the table of `secret-spellings.test.ts`.

import { describe, expect, test } from 'bun:test';
import { redactSecrets, secretBag } from './secrets';

const redacted = (value: string, text: string): string =>
  redactSecrets(
    text,
    secretBag(['KEY'], () => value),
  );

describe('unit · a value begins where its own first character does', () => {
  // The sign before it made an escape of the value's own first digits, and the accent in it had to
  // be read for the rest: whole neither as the text came nor as an address reads it.
  test.each([
    ['41café', '100%41caf%C3%A9', '100%[redacted]'],
    ['41café', '100%2541caf%C3%A9', '100%25[redacted]'],
    ['amp;é-1', 'Q&amp;&eacute;-1', 'Q&[redacted]'],
    ['u00e9é', '\\u00e9\\u00e9', '\\[redacted]'],
    ['n3é-1', 'C:\\n3\\u00e9-1', 'C:\\[redacted]'],
    ['39;é', '&#39;%C3%A9', '&#[redacted]'],
  ])('%s in %s', (value, text, expected) => {
    expect(redacted(value, text)).toBe(expected);
  });

  test('a sign that is a part of the value is one, before whatever it stands', () => {
    for (const value of [
      '50%41x',
      'a&amp;b',
      'a\\u0041',
      '%%%41',
      'ab-%',
      '\\\\\\\\x',
      '&&&&#39;',
    ]) {
      for (const text of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) {
        expect(redacted(value, `k=${text}é`)).toBe('k=[redacted]é');
      }
    }
  });

  test('two of them in one another, and one behind the other', () => {
    expect(redacted('abab', 'x%61babab!')).toBe('x[redacted]!');
    expect(redacted('abab', 'ab%61bab%61b')).toBe('[redacted]');
  });
});

describe('unit · a value is the one that was declared', () => {
  test('a plus in it is a plus', () => {
    expect(redacted('abcd+ef', 'abcd ef')).toBe('abcd ef');
    for (const text of ['abcd+ef', 'abcd%2Bef', 'abcd%2bef', 'abcd&#43;ef', 'abcd\\u002bef']) {
      expect(redacted('abcd+ef', text)).toBe('[redacted]');
    }
  });

  test('one that is written for an address is known by what it stands for, too', () => {
    for (const text of ['p%40ss+w0rd', 'p@ss w0rd', 'p@ss+w0rd', 'p%2540ss%2Bw0rd']) {
      expect(redacted('p%40ss+w0rd', text)).toBe('[redacted]');
    }
    for (const text of ['a/b=c', 'a%2Fb%3Dc', 'a%2fb%3dc']) {
      expect(redacted('a%2Fb%3dc', text)).toBe('[redacted]');
    }
    // Shorter than the floor once it is read: a word of any text.
    expect(redacted('%41%42', 'AB')).toBe('AB');
  });

  test('another byte inside it makes another text of it', () => {
    for (const text of ['caf%C3%A9%8042', 'cafe%CC%8142', 'caf&eacute;&shy;42']) {
      expect(redacted('café42', text)).toBe(text);
    }
  });
});

describe('unit · what is redacted stays as it is', () => {
  test.each(['acted', 'redacted', '[redacted]', 'cted]'])('a value of %s', (value) => {
    const secrets = secretBag(['KEY'], () => value);
    const once = redactSecrets(`say ${value} twice ${value}${value}`, secrets);
    expect(once).toStartWith('say [redacted] twice [redacted]');
    expect(redactSecrets(once, secrets)).toBe(once);
  });
});

describe('unit · base64', () => {
  const secrets = secretBag(['KEY'], () => 'hunter2>>?~');
  test.each([1, 2, 3, 4])(
    'its neighbours are found however they are written, %d in front',
    (lead) => {
      const user = '~'.repeat(lead);
      const whole = btoa(`${user}hunter2>>?~~~`);
      for (const write of [
        encodeURIComponent,
        (text: string) => encodeURIComponent(encodeURIComponent(text)),
        (text: string) => text.replaceAll('/', '\\/').replaceAll('+', '\\u002b'),
        (text: string) => text.replaceAll('/', '&#x2F;').replaceAll('+', '&#43;'),
        // Of any length: HTML sets no limit to the zeros.
        (text: string) =>
          Array.from(text, (char) => `&#${String(char.charCodeAt(0)).padStart(60, '0')};`).join(''),
      ]) {
        const safe = redactSecrets(write(whole), secrets);
        const [head = '', tail = ''] = safe.split('[redacted]');
        expect(safe).toContain('[redacted]');
        expect(write(whole)).toStartWith(head);
        // Neither half an escape nor a character that holds bits of the value.
        expect(head).toBe(write(whole.slice(0, Math.floor((lead * 8) / 6))));
        expect(tail).toBe(write(whole.slice(Math.ceil(((lead + 11) * 8) / 6))));
      }
    },
  );
});

describe('unit · a long text is read once', () => {
  // A fraction of a second each. A search that began again at every one of these pieces would take
  // the square of the length, which is minutes: past the time any test has.
  const LENGTH = 100_000;
  const values = ['hunter2/with space', "it's-me! é"];
  const secrets = secretBag(['0', '1'], (name) => values[Number(name)]);
  test.each([
    ['backslashes', '\\'],
    ['signs that are escaped', '%25'],
    ['bare signs', '%'],
    ['a sign behind a sign', '%%34%31'],
    ['numbers that an address goes on with', '&#48%30'],
    ['references to a sign', '&amp;'],
    ['bare ampersands', '&'],
    ['numbers that never begin', '&#'],
    ['numbers of zeros', '&#0000000000000000000000000000000000000000000000000000000000000'],
    ['names nobody closes', '&abcdefghijklmnopqrstuvwxyz'],
    ['bytes that lead nowhere', '%F0%9F%94'],
    ['bytes of a script', '\\xF0\\x9F'],
    ['braces nobody closes', '\\u{0000'],
    ['lines that go on', '\\\n'],
    ['the value on lines that go on', 'hunter2/\\\nwith\\\n spac\\\n'],
    ['numbers in octal', '\\101'],
    ['numbers of a style', '\\41 '],
    ['a value but its last letter', 'hunter2/with spac'],
    ['the same in escapes', 'hunter2%2Fwith%20spac'],
    ['the first letter of it', 'h'],
  ])('%s', (_, piece) => {
    const text = piece.repeat(Math.ceil(LENGTH / piece.length));
    expect(redactSecrets(text, secrets)).toHaveLength(text.length);
  });

  test('one number, and it is all zeros', () => {
    for (const text of [`&#${'0'.repeat(LENGTH)}`, `\\u{${'0'.repeat(LENGTH)}`]) {
      expect(redactSecrets(text, secrets)).toHaveLength(text.length);
    }
  });
});
