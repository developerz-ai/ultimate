// `restore()`'s storage half, run as the page would run it. The expression travels as text, so the
// test executes that text against a recording `localStorage`: a key spelled `__proto__` is legal
// storage (`browser-record.ts` reads it back as an own key), and an object literal built from it
// sets the literal's prototype instead of filing the key — the token silently never restored.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { browserRecord } from './browser-record';
import { fakeBrowserTarget } from './cdp-fake-target-fixture';
import type { CdpBrowserLike, CdpPageLike } from './cdp-port';
import { stubCookieJar, stubPageVerbs } from './cdp-port-stubs-fixture';
import { cdpTarget } from './cdp-target';
import type { SessionSnapshot } from './session-state';

const ORIGIN = 'https://shop.test';

/** A page on `ORIGIN` that RUNS each evaluated expression against its own `localStorage`. */
const storagePage = (): {
  readonly page: CdpPageLike;
  readonly stored: Map<string, string>;
  readonly expressions: string[];
} => {
  const stored = new Map<string, string>();
  const expressions: string[] = [];
  const localStorage = { setItem: (key: string, value: string) => stored.set(key, value) };
  const page: CdpPageLike = {
    ...stubPageVerbs(),
    url: () => `${ORIGIN}/account`,
    goto: () => Promise.resolve(undefined),
    content: () => Promise.resolve(''),
    // The page's own engine, standing in for the browser's: the language rule under test (what
    // an object literal does with `"__proto__"`) is the same in both. `new Function` also PARSES
    // the expression, so a raw line separator or `</script` in it fails here before any write.
    evaluate: (expression: string) => {
      expressions.push(expression);
      return Promise.resolve(new Function('localStorage', `return ${expression};`)(localStorage));
    },
    click: () => Promise.resolve(),
    type: () => Promise.resolve(),
    select: () => Promise.resolve([]),
    screenshot: () => Promise.resolve(new Uint8Array()),
    pdf: () => Promise.resolve(new Uint8Array()),
    setRequestInterception: () => Promise.resolve(),
    on: () => undefined,
    frames: () => [],
    close: () => Promise.resolve(),
  };
  return { page, stored, expressions };
};

describe('unit · restore() writes every stored key back, whatever it is called', () => {
  test('a key spelled __proto__ is restored as a key, beside an ordinary one', async () => {
    const { page, stored } = storagePage();
    const browser: CdpBrowserLike = {
      ...stubCookieJar(),
      newPage: () => Promise.resolve(page),
      target: () => fakeBrowserTarget().target,
      close: () => Promise.resolve(),
      process: () => null,
    };
    const target = await cdpTarget({
      page,
      browser,
      rules: { allowHosts: ['shop.test'] },
      clock: frozenClock(),
    });
    // Built the way `session()` builds one read OUT of a page: `JSON.parse` files `__proto__` as
    // an own key, and `browserRecord` keeps it on a null prototype.
    const storage = browserRecord(JSON.parse('{"__proto__":"bearer-1","theme":"dark"}'));
    const session: SessionSnapshot = {
      cookies: [],
      headers: {},
      storage,
      userAgent: 'test',
      origin: ORIGIN,
    };
    await target.restore(session);
    expect([...stored.entries()].sort()).toEqual([
      ['__proto__', 'bearer-1'],
      ['theme', 'dark'],
    ]);
  });

  test('a stored key and value carrying JS-hostile characters are escaped in the generated code', async () => {
    const { page, expressions } = storagePage();
    const browser: CdpBrowserLike = {
      ...stubCookieJar(),
      newPage: () => Promise.resolve(page),
      target: () => fakeBrowserTarget().target,
      close: () => Promise.resolve(),
      process: () => null,
    };
    const target = await cdpTarget({
      page,
      browser,
      rules: { allowHosts: ['shop.test'] },
      clock: frozenClock(),
    });
    const session: SessionSnapshot = {
      cookies: [],
      headers: {},
      storage: browserRecord({ 'line\u2028key': '</script><b>\u2029"quoted"\\slash' }),
      userAgent: 'test',
      origin: ORIGIN,
    };
    await target.restore(session);
    const writes = expressions.filter((expression) => expression.includes('setItem'));
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toContain('\u2028');
    expect(writes[0]).not.toContain('\u2029');
    expect(writes[0]).not.toContain('</script');
    expect(writes[0]).toContain('\\u003c');
    expect(writes[0]).toContain('\\u2028');
    expect(writes[0]).toContain('\\u2029');
  });

  test('a stored key and value carrying JS-hostile characters round-trip byte-for-byte', async () => {
    const { page, stored } = storagePage();
    const browser: CdpBrowserLike = {
      ...stubCookieJar(),
      newPage: () => Promise.resolve(page),
      target: () => fakeBrowserTarget().target,
      close: () => Promise.resolve(),
      process: () => null,
    };
    const target = await cdpTarget({
      page,
      browser,
      rules: { allowHosts: ['shop.test'] },
      clock: frozenClock(),
    });
    const key = 'a\u2028b\u2029c<d>"e\\f';
    const value = '</script>\u2028\u2029"quoted"\\slash';
    const session: SessionSnapshot = {
      cookies: [],
      headers: {},
      storage: browserRecord(JSON.parse(JSON.stringify({ [key]: value }))),
      userAgent: 'test',
      origin: ORIGIN,
    };
    await target.restore(session);
    expect([...stored.entries()]).toEqual([[key, value]]);
  });
});
