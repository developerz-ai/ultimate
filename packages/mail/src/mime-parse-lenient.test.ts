// What a sender may legally write, or often writes, that the parser showed the reader wrong or
// refused the whole message for: a comment beside a parameter, a soft break with nothing after it,
// a comment inside a comment, and a raw byte where a percent escape belongs.

import { describe, expect, test } from 'bun:test';
import { parseMime } from './mime-parse';
import { parseAddressList } from './mime-parse-address';
import { decodeWords, parseStructured } from './mime-parse-headers';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text.replace(/\n/g, '\r\n'));
const textOf = (headers: string, body: string): string | undefined =>
  parseMime(bytes(`From: a@x.test\n${headers}\n\n${body}`)).text;

describe('quoted-printable that ends on a soft break', () => {
  // RFC 2045 §6.7: `=` cannot be the last character of the encoded data, so there it breaks a line.
  test('before a boundary the break is not shown as an equals sign', () => {
    const headers = 'Content-Type: multipart/mixed; boundary=b';
    const part = 'Content-Transfer-Encoding: quoted-printable\n\n1 =3D 1, hello=';
    expect(textOf(headers, `--b\n${part}\n--b--\n`)).toBe('1 = 1, hello');
  });

  test('an encoded word keeps what it ends on', () => {
    expect(decodeWords('=?utf-8?Q?1+1=?=')).toBe('1+1=');
  });
});

describe('a comment beside a value (RFC 2045 §5.1)', () => {
  test('a charset is still the charset', () => {
    const headers = 'Content-Type: text/plain; charset=iso-8859-1 (Western)';
    const encoding = 'Content-Transfer-Encoding: quoted-printable (soft)';
    expect(textOf(`${headers}\n${encoding}`, 'caf=E9')).toBe('café');
  });

  test('a quoted boundary is still the boundary', () => {
    const headers = 'Content-Type: multipart/mixed; boundary="b" (made by hand)';
    expect(textOf(headers, '--b\n\nhi\n--b--\n')).toBe('hi');
  });

  test('a file name keeps the parentheses its sender left unquoted', () => {
    const value = parseStructured('attachment; filename=report (1).pdf');
    expect(value.params.get('filename')).toBe('report (1).pdf');
  });
});

test('a raw character in an extended file name is read, as an escaped one is', () => {
  const value = parseStructured("attachment; filename*=UTF-8''naïve%20plän%C3%A9.pdf");
  expect(value.params.get('filename')).toBe('naïve pläné.pdf');
});

test.each([
  ['jane@x.test (Jane (work) Doe)', 'Jane (work) Doe'],
  ['jane@x.test (Jane \\) Doe)', 'Jane ) Doe'],
  ['jane@x.test (Jane Doe)', 'Jane Doe'],
  ['"j(1)"@x.test (Jane)', 'Jane'],
  ['jane@x.test (Jane', undefined],
])('%s: the name is the whole comment', (header, name) => {
  expect(parseAddressList(header).map((entry) => entry.name)).toEqual([name]);
});
