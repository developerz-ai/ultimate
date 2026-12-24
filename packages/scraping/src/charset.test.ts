// The charset of a page the HTTP leg read, by the WHATWG order: byte order mark, `content-type`,
// `<meta>` / XML declaration in the first 1,024 bytes, then UTF-8
// (html.spec.whatwg.org, "encoding sniffing algorithm"). Every page was read as UTF-8, silently.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { decodePage } from './charset';
import { httpOverFetch } from './http';
import type { NetworkEntry } from './rings';
import { boundedRing } from './rings';
import { EMPTY_SESSION } from './session-state';

/** One byte per character, so a test can write a page in the bytes it was served as. */
const latin = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(text, (character) => character.charCodeAt(0));
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** `日本` as Shift_JIS, `Привет` as windows-1251. */
const SJIS = new Uint8Array([0x93, 0xfa, 0x96, 0x7b]);
const CP1251 = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);

describe('unit · the header names the charset', () => {
  test.each([
    ['text/html; charset=windows-1252', latin('Caf\xe9 \x80'), 'Café €'],
    ['text/html; charset=ISO-8859-1', latin('Caf\xe9 \x80'), 'Café €'],
    ['text/plain; charset=Shift_JIS', SJIS, '日本'],
    ['text/html;charset="windows-1251"', CP1251, 'Привет'],
    ["text/html; Charset = 'windows-1251'", CP1251, 'Привет'],
    ['application/json; charset=windows-1251', CP1251, 'Привет'],
    ['text/html; charset=utf-8', utf8('Café €'), 'Café €'],
  ] as const)('%s', (type, bytes, text) => {
    expect(decodePage(bytes, type)).toBe(text);
  });

  test('a label no runtime knows leaves the page to say, then UTF-8', () => {
    const page = latin('<meta charset="iso-8859-1">caf\xe9');
    expect(decodePage(page, 'text/html; charset=nonsense')).toContain('café');
    expect(decodePage(utf8('café'), 'text/plain; charset=nonsense')).toBe('café');
  });
});

describe('unit · a byte order mark outranks the header', () => {
  test('UTF-8 and both UTF-16 orders, the mark itself dropped', () => {
    const le = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0xac, 0x20]);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x41, 0x20, 0xac]);
    const eight = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('A€')]);
    for (const bytes of [le, be, eight]) {
      expect(decodePage(bytes, 'text/html; charset=windows-1252')).toBe('A€');
      expect(decodePage(bytes, null)).toBe('A€');
    }
  });
});

describe('unit · the page names it when the header does not', () => {
  test.each([
    ['a meta charset', '<html><head><meta charset="iso-8859-1"></head>caf\xe9'],
    ['unquoted, in any case', '<META CharSet=ISO-8859-1><title>caf\xe9'],
    [
      'the http-equiv pragma',
      '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">caf\xe9',
    ],
    ['the first one the runtime knows', '<meta charset=nope><meta charset=latin1>caf\xe9'],
    ['the first of two that disagree', '<meta charset=latin1><meta charset=windows-1251>caf\xe9'],
    ['an XML declaration', '<?xml version="1.0" encoding="ISO-8859-1"?><html>caf\xe9'],
  ] as const)('%s', (_, page) => {
    expect(decodePage(latin(page), 'text/html')).toContain('café');
    expect(decodePage(latin(page), null)).toContain('café');
  });

  test('a feed is read by its declaration', () => {
    const feed = latin("<?xml version='1.0' encoding='windows-1252'?><rss>caf\xe9</rss>");
    for (const type of ['application/rss+xml', 'text/xml', 'application/xml']) {
      expect(decodePage(feed, type)).toContain('café');
    }
  });

  test.each([
    ['a comment', '<!-- <meta charset="iso-8859-1"> -->'],
    ['a content attribute with no pragma', '<meta name="x" content="charset=iso-8859-1">'],
    ['text that merely mentions it', 'charset=iso-8859-1 '],
  ] as const)('%s names nothing: UTF-8', (_, head) => {
    expect(decodePage(utf8(`${head}café`), 'text/html')).toBe(`${head}café`);
  });

  test('a UTF-16 label in ASCII bytes cannot be true, and is UTF-8, as the standard says', () => {
    const page = '<meta charset="utf-16le">café';
    expect(decodePage(utf8(page), 'text/html')).toBe(page);
  });

  test('only the first 1,024 bytes are searched, and only of a page', () => {
    const far = `${' '.repeat(1_024)}<meta charset="iso-8859-1">é`;
    expect(decodePage(utf8(far), 'text/html')).toBe(far);
    const json = '{"html":"<meta charset=iso-8859-1>","name":"é"}';
    expect(decodePage(utf8(json), 'application/json')).toBe(json);
  });

  test('a tag cut at the limit, or never closed, is no reason to fail', () => {
    for (const page of ['<meta charset="iso-8', '<meta '.repeat(400), '<?xml encoding="', '<']) {
      expect(decodePage(utf8(page), 'text/html')).toBe(page);
    }
  });
});

test('unit · the HTTP leg answers the page as its bytes were written', async () => {
  const http = httpOverFetch({
    rules: { allowHosts: ['old.test'] },
    clock: frozenClock(),
    timeoutMs: 1_000,
    network: boundedRing<NetworkEntry>(),
    session: () => Promise.resolve(EMPTY_SESSION),
    fetch: () =>
      Promise.resolve(
        new Response(latin('{"city":"M\xe1laga"}'), {
          headers: { 'content-type': 'application/json; charset=iso-8859-1' },
        }),
      ),
  });
  const response = await http.request('https://old.test/city');
  expect(await response.text()).toBe('{"city":"Málaga"}');
  expect(await response.json()).toEqual({ city: 'Málaga' });
});
