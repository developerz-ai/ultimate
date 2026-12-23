// `style.cssText` read as a browser reads it: a `;` ends a declaration only where CSS says it does,
// never inside a string or a `url(…)`.

import { describe, expect, test } from 'bun:test';
import { FakeStyle } from './island-dom-style';

const parsed = (text: string): Readonly<Record<string, string>> => {
  const style = new FakeStyle();
  style.cssText = text;
  return Object.fromEntries(style.properties);
};

describe('unit · FakeStyle · cssText', () => {
  test('a data: URL keeps its semicolon, quoted either way or bare', () => {
    for (const url of [
      'url("data:image/png;base64,AAAA")',
      "url('data:image/png;base64,AAAA')",
      'url(data:image/png;base64,AAAA)',
    ]) {
      expect(parsed(`background: ${url}; color: red`)).toEqual({ background: url, color: 'red' });
    }
  });

  test('a string holds anything: a semicolon, a parenthesis, an escaped quote', () => {
    expect(parsed(String.raw`content: "a;)\";b"; width: 1px`)).toEqual({
      content: String.raw`"a;)\";b"`,
      width: '1px',
    });
  });

  test('nested parentheses close in turn, and the next declaration is its own', () => {
    expect(parsed('width: calc((1px + 2px) * 2); --gap: 8px;')).toEqual({
      width: 'calc((1px + 2px) * 2)',
      '--gap': '8px',
    });
  });

  test('what never closes runs to the end, and a stray close opens nothing', () => {
    expect(parsed('background: url("x; color: red')).toEqual({ background: 'url("x; color: red' });
    expect(parsed('margin: 1px); color: red')).toEqual({ margin: '1px)', color: 'red' });
  });

  test('a write reads back, and undefined clears as Solid’s reset does', () => {
    const style = new FakeStyle();
    style.cssText = 'background: url("data:image/png;base64,AAAA"); color: red';
    const text = style.cssText;
    style.cssText = text;
    expect(style.cssText).toBe(text);
    Reflect.set(style, 'cssText', undefined);
    expect(style.properties.size).toBe(0);
  });
});
