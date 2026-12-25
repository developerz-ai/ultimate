// The offline read against what a browser answers. The table is `html-pages-fixture.ts`, and
// `real-chrome.e2e.test.ts` puts the same one to a real Chrome, so a wrong expectation here is red
// there.

import { describe, expect, test } from 'bun:test';
import { htmlAccessibility } from './html-a11y';
import { HTML_PAGE_CASES } from './html-pages-fixture';
import { queryHtml } from './html-query';

describe('unit · an offline page is read as a browser reads it', () => {
  test.each(HTML_PAGE_CASES.map((row) => [row.rule, row] as const))('%s', async (_rule, row) => {
    const found = await queryHtml(row.html, row.selector);
    expect(found).toMatchObject([...row.expected]);
    expect(found).toHaveLength(row.expected.length);
  });
});

describe('unit · what is this read’s own', () => {
  test('rows an endpoint sent with no table round them are kept', async () => {
    const rows = '<tr><td>1<td>2</tr><tr><td>3</td></tr>';
    expect((await queryHtml(rows, 'tr')).map((row) => row.text)).toEqual(['12', '3']);
    expect((await queryHtml(rows, 'tr > td')).map((cell) => cell.text)).toEqual(['1', '2', '3']);
  });

  test('nothing offline carries a box or a hit-target: there is no layout engine', async () => {
    const [element] = await queryHtml('<button id="b">Go</button>', '#b');
    expect(element?.box).toBeUndefined();
    expect(element?.hitTarget).toBeUndefined();
  });

  test('attributes are the page’s own names, and no name of an object', async () => {
    const [element] = await queryHtml('<p constructor="Foo" __proto__="x">a</p>', 'p');
    expect(element?.attrs['constructor']).toBe('Foo');
    expect(Object.keys(element?.attrs ?? {})).toEqual(['constructor', '__proto__']);
    expect(element?.attrs['toString']).toBeUndefined();
  });

  test('a selector names what it names: a class, an id and a value spelled like a tag', async () => {
    const html =
      '<svg class="title" id="style"></svg><p title="svg" class="svg">x</p><style></style>';
    const tags = async (selector: string) =>
      (await queryHtml(html, selector)).map(({ tag }) => tag);
    expect(await tags('.title')).toEqual(['svg']);
    expect(await tags('#style')).toEqual(['svg']);
    expect(await tags('p.svg[title="svg"]')).toEqual(['p']);
    expect(await tags('SVG, style')).toEqual(['svg', 'style']);
    expect(await tags('body > :not(svg)')).toEqual(['p', 'style']);
  });

  test('a selector the engine has no word for is refused, never an empty answer', async () => {
    await expect(queryHtml('<p>x</p>', 'p::before')).rejects.toMatchObject({
      name: 'HTMLRewriterError',
    });
  });

  test.each([
    '<',
    '</',
    '<p',
    '<p a',
    '<p a="',
    "<p a='x",
    '<!--',
    '<![CDATA[',
    '<script>',
    '&',
    '&#',
    '&#x',
  ])('a page that stops at %p is read to its end', async (stop) => {
    expect((await queryHtml(`<b>x</b>${stop}`, 'b'))[0]?.text).toBe('x');
  });

  /** `part(0) part(1) …`, `size` characters of it. */
  const numbered =
    (part: (at: number) => string) =>
    (size: number): string => {
      let text = '';
      for (let at = 0; text.length < size; at += 1) text += part(at);
      return text;
    };
  const repeated = (part: string) => (size: number) => part.repeat(size / part.length);
  /** Half the page one long tag, half of it many elements: each half alone is quick. */
  const under = (open: string, many: string, long: string, close: string) => (size: number) =>
    `${open}${repeated(long)(size / 2)}${close}${repeated(many)(size / 2)}`;

  test.each<readonly [string, (size: number) => string]>([
    ['elements inside each other', repeated('<div>')],
    ['a `<b>` each block opens again', repeated('<b><p>')],
    ['links that end each other', repeated('<a>b')],
    ['text moved out of a table', repeated('<table><b>')],
    ['a second `<html>` with a new attribute each time', numbered((at) => `<html a${at}>`)],
    ['a second `<body>` with a new attribute each time', numbered((at) => `<body a${at}>`)],
    ['a long style above many elements', under('<div style="', '<i>x</i>', 'color:red;', '">')],
    ['a long tag opened again in every block', under('<p><b title="', '<p>x', 'words ', '">')],
    [
      'a field named by many elements',
      (size) =>
        `<a aria-labelledby="${numbered((at) => `i${at} `)(size)}"></a>${numbered((at) => `<i id=i${at}>x</i>`)(size)}`,
    ],
    [
      'a field that names one long text many times',
      (size) =>
        `<p id="t">${'word '.repeat(size / 10)}</p><a aria-labelledby="${'t '.repeat(size / 4)}">`,
    ],
    ['fields each in a label of its own', repeated('<label>a <input></label>')],
    [
      'fields each named by a label that is not round it',
      numbered((at) => `<label for=i${at}>a</label><input id=i${at}>`),
    ],
    [
      'one field with many labels',
      (size) => `<input id=i>${repeated('<label for=i>a</label>')(size)}`,
    ],
  ])(
    'time grows with the page and not with its square: %s',
    async (_what, page) => {
      const cost = async (size: number): Promise<number> => {
        const html = page(size);
        let best = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 3; run += 1) {
          const before = process.cpuUsage();
          await queryHtml(html, '*');
          await htmlAccessibility(html, 'a', 25);
          await htmlAccessibility(html, 'input', size);
          // Both: the kernel splits a short run between them by its tick, and either alone reads 0.
          const { user, system } = process.cpuUsage(before);
          best = Math.min(best, user + system);
        }
        return best;
      };
      await cost(8_000);
      // Eight times the page: 8 is linear and 64 is its square.
      expect((await cost(64_000)) / (await cost(8_000))).toBeLessThan(24);
    },
    60_000,
  );

  test('past its budget a page of copies is still read whole, with its text in order', async () => {
    const html = `<p><b title="${'x'.repeat(100_000)}">${'<p>a</p>'.repeat(1_000)}<p>end</p>`;
    const paragraphs = await queryHtml(html, 'p');
    expect(paragraphs).toHaveLength(1_002);
    expect(paragraphs.at(-1)?.text).toBe('end');
    // A thousand copies of 100 KB would be 100 MB of markup.
    const copies = (await queryHtml(html, 'p > b')).length;
    expect(copies).toBeGreaterThan(5);
    expect(copies).toBeLessThan(50);
  });
});
