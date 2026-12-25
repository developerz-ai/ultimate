// One table of pages and what a browser answers for them, asked twice: `html-query.test.ts` puts it
// to the offline read, `real-chrome.e2e.test.ts` to a real Chrome. The expected column is the HTML
// standard's; `rule` names the part of it, by section of html.spec.whatwg.org.

import type { ElementSnapshot } from './target';

export interface HtmlPageCase {
  readonly rule: string;
  readonly html: string;
  readonly selector: string;
  /** One entry per match, in document order, with the fields the case is about. */
  readonly expected: readonly Partial<ElementSnapshot>[];
}

const texts = (...found: readonly string[]): readonly Partial<ElementSnapshot>[] =>
  found.map((text) => ({ text }));

/** Written with no doctype: what a page without one keeps is a case of its own below. */
const page = (body: string): string =>
  `<!doctype html><html><head></head><body>${body}</body></html>`;

export const HTML_PAGE_CASES: readonly HtmlPageCase[] = [
  {
    rule: 'querySelectorAll: a match round another comes first',
    html: page(
      '<div class="card">Outer <div class="card">Inner</div></div><p class="card">Last</p>',
    ),
    selector: '.card',
    expected: texts('Outer Inner', 'Inner', 'Last'),
  },
  {
    rule: '13.1.2.4: a <li> ends where the next begins, and a list inside one is its own',
    html: page('<ul><li>one<li>two<ul><li>two a<li>two b</ul><li>three</ul>'),
    selector: 'li',
    expected: texts('one', 'twotwo atwo b', 'two a', 'two b', 'three'),
  },
  {
    rule: '13.1.2.4: <dt> and <dd> end each other',
    html: page('<dl><dt>Price<dd>5<dt>Stock<dd>none</dl>'),
    selector: 'dt, dd',
    expected: texts('Price', '5', 'Stock', 'none'),
  },
  {
    rule: '13.1.2.4: a cell ends at the next cell, a row at the next row',
    html: page('<table><tr><th>Id<th>Total<tr><td>1<td>9.50<tr><td>2<td>3</table>'),
    selector: 'td',
    expected: texts('1', '9.50', '2', '3'),
  },
  {
    rule: '13.1.2: an element with no end tag is over where it opens, and holds nothing',
    html: page('<p><img src="/a.png">one<br>two<input value="v">three</p>'),
    selector: 'p, p > img, p > br, p > input',
    expected: [
      { tag: 'p', text: 'onetwothree' },
      { tag: 'img', text: '' },
      { tag: 'br', text: '' },
      { tag: 'input', text: '', value: 'v' },
    ],
  },
  {
    rule: '13.2.6.4.9: a <tr> written straight into a <table> is in a <tbody>',
    html: page('<table><tr><td>1</td></tr></table>'),
    selector: 'table > tbody > tr',
    expected: texts('1'),
  },
  {
    rule: '13.2.6.4.9: and so it is no child of the table',
    html: page('<table><tr><td>1</td></tr></table>'),
    selector: 'table > tr',
    expected: [],
  },
  {
    rule: '13.1.2.4: a <p> ends at the next one, and at any block',
    html: page('<p>one<p>two<div>three</div>four'),
    selector: 'p',
    expected: texts('one', 'two'),
  },
  {
    rule: '13.2.6.4.7: </p> with no <p> open is an empty paragraph',
    html: page('<div>x</p>y</div>'),
    selector: 'p',
    expected: texts(''),
  },
  {
    rule: '13.2.6.2: a page with no doctype keeps a <table> inside the <p> before it',
    html: '<p>before<table><tr><td>1</table>',
    selector: 'p',
    expected: texts('before1'),
  },
  {
    rule: '13.2.6.2: with one, the <p> ends there',
    html: page('<p>before<table><tr><td>1</table>'),
    selector: 'p',
    expected: texts('before'),
  },
  {
    rule: '13.2.6.1: text written between a table and its cells stands before the table',
    html: page('<table id="t">Total<tr><td>1</td></tr></table>'),
    selector: '#t',
    expected: texts('1'),
  },
  {
    rule: '13.2.6.4.9: a <form> between a table and its rows holds none of the fields',
    html: page('<table><form id="f"><tr><td><input name="q"></td></tr></form></table>'),
    selector: 'form input',
    expected: [],
  },
  {
    rule: '13.2.6.4.7: a link ends at the next link',
    html: page('<a href="/1">one <a href="/2">two</a>'),
    selector: 'a',
    expected: [
      { text: 'one', attrs: { href: '/1' } },
      { text: 'two', attrs: { href: '/2' } },
    ],
  },
  {
    rule: '13.2.4.3: an unclosed <b> is opened again in every block after it',
    html: page('<p>a <b>b<p>c</p><p>d</p>'),
    selector: 'p b',
    expected: texts('b', 'c', 'd'),
  },
  {
    rule: '13.2.6.4.7, the adoption agency: a </b> inside a paragraph ends the bold there',
    html: page('<b>one<p>two</b>three</p>'),
    selector: 'b',
    expected: texts('one', 'two'),
  },
  {
    rule: '13.2.4.1: a fragment is in a <body>, and its <title> in the <head>',
    html: '<title>Orders</title><p>hi',
    selector: 'html, head > title, body > p',
    expected: [
      { tag: 'html', text: 'Ordershi' },
      { tag: 'title', text: 'Orders' },
      { tag: 'p', text: 'hi' },
    ],
  },
  {
    rule: '13.2.5.72: references in text, named, numbered and without a semicolon',
    html: page(
      '<p>Fish &amp; Chips &euro;5&nbsp;each &#8217;&#x2019; &#128; &copy2026 &notit; &bogus;</p>',
    ),
    selector: 'p',
    expected: texts('Fish & Chips €5 each ’’ € ©2026 ¬it; &bogus;'),
  },
  {
    rule: '13.2.5.72: one pass, so an escaped reference is its own text',
    html: page('<p>&amp;lt;b&amp;gt;</p>'),
    selector: 'p',
    expected: texts('&lt;b&gt;'),
  },
  {
    rule: '13.2.5.73: in an attribute, a name that runs on into `=` or a letter is not one',
    html: page('<a href="/x?a=1&amp;b=2&copy=3&reg4">go</a>'),
    selector: 'a',
    expected: [{ attrs: { href: '/x?a=1&b=2&copy=3&reg4' } }],
  },
  {
    rule: '13.2.5.33: the first spelling of an attribute wins, names in lower case',
    html: page("<A HREF=/one href=/two Data-Id='7' hidden>x</A>"),
    selector: 'a',
    expected: [{ tag: 'a', attrs: { href: '/one', 'data-id': '7', hidden: '' } }],
  },
  {
    rule: '13.2.5.6: a `<` that opens no tag is a character',
    html: page('<p>1 < 2 and a<3</p>'),
    selector: 'p',
    expected: texts('1 < 2 and a<3'),
  },
  {
    rule: '13.2.5.42: a comment is no markup, and one that never ends takes the rest',
    html: page('<p>a</p><!-- <p>b</p> --><p>c</p><!-- <p>d</p>'),
    selector: 'p',
    expected: texts('a', 'c'),
  },
  {
    rule: '13.2.6.2: the content of a <script> or a <textarea> is text',
    html: page(
      '<script>const row = "<li>no</li>"</script><textarea>\n<li>no</li> &amp;</textarea>',
    ),
    selector: 'li, script, textarea',
    expected: [
      { tag: 'script', text: 'const row = "<li>no</li>"' },
      { tag: 'textarea', text: '<li>no</li> &', value: '<li>no</li> &' },
    ],
  },
  {
    rule: '13.2.6.4.7: a <noscript> is text to a browser that runs scripts',
    html: page('<img src="/a.png"><noscript><img src="/b.png"></noscript>'),
    selector: 'img',
    expected: [{ attrs: { src: '/a.png' } }],
  },
  {
    rule: '4.12.3: what a <template> holds is not in the document',
    html: page('<ul><template><li>{{name}}</li></template><li>Ada</li></ul>'),
    selector: 'li',
    expected: texts('Ada'),
  },
  {
    rule: '13.2.6.5: inside an <svg> a self-closing tag closes',
    html: page('<svg><g><path d="1"/><path d="2"/></g><title>Icon</title></svg><p>after</p>'),
    selector: 'g > path, svg > title, body > p',
    expected: [
      { tag: 'path', attrs: { d: '1' } },
      { tag: 'path', attrs: { d: '2' } },
      { tag: 'title', text: 'Icon' },
      { tag: 'p', text: 'after' },
    ],
  },
  {
    rule: '4.10.10: an option with no value attribute has its text for one, and its select the chosen',
    html: page(
      '<select id="a"><option>Red<option selected> Dark  blue </select><select id="b"><option value="1" disabled>x<option value="2">y</select><select id="c" multiple><option>z</select>',
    ),
    selector: 'select, option',
    expected: [
      { tag: 'select', value: 'Dark blue' },
      { tag: 'option', value: 'Red' },
      { tag: 'option', value: 'Dark blue' },
      { tag: 'select', value: '2' },
      { tag: 'option', value: '1', enabled: false },
      { tag: 'option', value: '2', enabled: true },
      { tag: 'select', value: '' },
      { tag: 'option', value: 'z' },
    ],
  },
  {
    rule: '4.10.5.4: a checkbox with no value is `on`; an element with no such property has none',
    html: page(
      '<input type="checkbox"><input value="v"><button value="b">x</button><div value="d">x</div>',
    ),
    selector: 'input, button, div',
    expected: [{ value: 'on' }, { value: 'v' }, { value: 'b' }, { value: '' }],
  },
  {
    rule: '15.3.1 and CSS: what hides an element, and what only says so to a screen reader',
    html: page(
      '<p hidden>a</p><p style="display:none">b</p><p style="color:red; VISIBILITY : hidden"><b>c</b></p><p style="opacity:0">d</p><dialog>e</dialog><dialog open>f</dialog><p aria-hidden="true">g</p><p style="display:none;display:block">h</p>',
    ),
    selector: 'p, b, dialog',
    expected: [
      { text: 'a', visible: false },
      { text: 'b', visible: false },
      { tag: 'p', text: 'c', visible: false },
      { tag: 'b', text: 'c', visible: false },
      { text: 'd', visible: false },
      { text: 'e', visible: false },
      { text: 'f', visible: true },
      { text: 'g', visible: true },
      { text: 'h', visible: true },
    ],
  },
  {
    rule: '15.3.1: elements a browser never shows by itself, and what an author can still show',
    html: page(
      '<datalist><option>a</option></datalist><div popover>b</div><audio></audio><audio controls></audio><style style="display:block">p{}</style><input type="hidden"><p style="display:none!important;display:block">c</p><p hidden="until-found">d</p>',
    ),
    selector: 'datalist, div, audio, style, input, p',
    expected: [
      { tag: 'datalist', visible: false },
      { tag: 'div', visible: false },
      { tag: 'audio', visible: false },
      { tag: 'audio', visible: true },
      { tag: 'style', visible: true },
      { tag: 'input', visible: false },
      { text: 'c', visible: false },
      { text: 'd', visible: true },
    ],
  },
  {
    rule: '4.10.18.5: `disabled` is a property of a control, and nothing on any other element',
    html: page(
      '<button disabled>a</button><a disabled>b</a><button aria-disabled="true">c</button>',
    ),
    selector: 'button, a',
    expected: [{ enabled: false }, { enabled: true }, { enabled: false }],
  },
];
