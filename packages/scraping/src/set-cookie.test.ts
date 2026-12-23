// One `Set-Cookie` line as the cookie a browser would keep for it (RFC 6265 §5.2, §5.3), and the
// `cookie:` header a jar earns back. What the HTTP leg then does with it: `driver-cdp-jar.test.ts`.

import { describe, expect, test } from 'bun:test';
import { fakeCdpBrowser } from './cdp-fake-fixture';
import { cookieHeaderFor } from './cookie-scope';
import { cookiesSetBy } from './set-cookie';
import type { ScrapeCookie } from './target';

const NOW = new Date('2026-12-23T12:00:00Z');
const from = (line: string, url = 'https://shop.test/account/login?next=1') => {
  const headers = new Headers();
  headers.append('set-cookie', line);
  return cookiesSetBy(headers, url, NOW)[0];
};

describe('unit · one Set-Cookie line', () => {
  test('with no attribute it is this host and this directory alone', () => {
    expect(from('sid=abc')).toEqual({
      name: 'sid',
      value: 'abc',
      domain: 'shop.test',
      path: '/account',
      httpOnly: false,
      secure: false,
    });
  });

  test('every attribute, in any case, the value left as written', () => {
    expect(
      from('sid=a%20b=="; Path=/; DOMAIN=.Shop.test; secure; HttpOnly; SameSite=none; Max-Age=60'),
    ).toEqual({
      name: 'sid',
      value: 'a%20b=="',
      domain: '.shop.test',
      path: '/',
      expires: NOW.getTime() / 1_000 + 60,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
    });
  });

  test('a Domain the host is not under is refused, never narrowed', () => {
    expect(from('a=1; Domain=evil.test')).toBeUndefined();
    expect(from('a=1; Domain=sub.shop.test')).toBeUndefined();
    expect(from('a=1; Domain=op.test')).toBeUndefined();
    expect(from('a=1; Domain=0.0.1', 'http://127.0.0.1/')).toBeUndefined();
    expect(from('a=1; Domain=shop.test', 'https://www.shop.test/')?.domain).toBe('.shop.test');
    expect(from('a=1; Domain=127.0.0.1', 'http://127.0.0.1/')?.domain).toBe('127.0.0.1');
  });

  test('Secure over plaintext is refused, a relative Path is the default one', () => {
    expect(from('a=1; Secure', 'http://shop.test/')).toBeUndefined();
    expect(from('a=1; Secure', 'http://localhost:3000/')?.secure).toBe(true);
    expect(from('a=1; Path=admin')?.path).toBe('/account');
    expect(from('a=1', 'https://shop.test/login')?.path).toBe('/');
  });

  test('nameless is a cookie; nothing at all is not', () => {
    expect(from('=viaheader')).toMatchObject({ name: '', value: 'viaheader' });
    expect(from('justvalue')).toMatchObject({ name: '', value: 'justvalue' });
    expect(from('=')).toBeUndefined();
    expect(from('; Path=/')).toBeUndefined();
    expect(from(`a=${'x'.repeat(4_096)}`)).toBeUndefined();
  });

  test('Max-Age outranks Expires, and either can say "gone"', () => {
    const past = 'Expires=Thu, 01 Jan 1970 00:00:01 GMT';
    expect(from(`a=1; ${past}`)?.expires).toBe(1);
    expect(from(`a=1; Max-Age=60; ${past}`)?.expires).toBe(NOW.getTime() / 1_000 + 60);
    expect(from('a=1; Max-Age=0')?.expires).toBe(1);
    expect(from('a=1; Max-Age=-5')?.expires).toBe(1);
    expect(from('a=1; Max-Age=soon')?.expires).toBeUndefined();
  });

  test.each([
    ['Wed, 23 Dec 2026 13:00:00 GMT', '2026-12-23T13:00:00Z'],
    ['Wed, 23-Dec-2026 13:00:00 GMT', '2026-12-23T13:00:00Z'],
    ['Wednesday, 23-Dec-26 13:00:00 GMT', '2026-12-23T13:00:00Z'],
    // No zone written: a cookie date is UTC, never this machine's.
    ['Wed Dec 23 13:00:00 2026', '2026-12-23T13:00:00Z'],
  ] as const)('Expires=%s', (written, at) => {
    expect(from(`a=1; Expires=${written}`)?.expires).toBe(Date.parse(at) / 1_000);
  });

  test('a date that is none leaves a session cookie, as a browser does', () => {
    for (const written of ['0', '-1', 'Session', 'Wed, 31 Foo 2026 13:00:00 GMT', '']) {
      expect(from(`a=1; Expires=${written}`)?.expires).toBeUndefined();
    }
  });
});

describe('unit · the header a jar earns', () => {
  const cookie = (name: string, value: string): ScrapeCookie => ({
    name,
    value,
    domain: 'shop.test',
    path: '/',
    httpOnly: false,
    secure: false,
  });

  test('a nameless cookie is sent as its bare value (RFC 6265bis §5.8.3)', () => {
    const jar = [cookie('', 'v'), cookie('sid', 'abc'), cookie('cleared', '')];
    expect(cookieHeaderFor(jar, 'https://shop.test/')).toBe('v; sid=abc; cleared=');
  });
});

test('unit · the fake browser keeps a jar the way a real one does', async () => {
  const browser = fakeCdpBrowser({ url: 'https://shop.test/', html: '', pages: {} });
  const base = { domain: 'shop.test', path: '/', httpOnly: false, secure: false };
  await browser.setCookie({ name: 'a', value: '1', ...base }, { name: 'b', value: '1', ...base });
  await browser.setCookie({ name: 'a', value: '2', ...base });
  await browser.setCookie({ name: 'b', value: '', ...base, expires: 1 });
  expect(await browser.cookies()).toEqual([{ name: 'a', value: '2', ...base }]);
});
