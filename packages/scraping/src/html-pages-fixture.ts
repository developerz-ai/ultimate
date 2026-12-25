// One table of pages and what a browser answers for them, asked twice: `html-query.test.ts` puts it
// to the offline read, `real-chrome.e2e.test.ts` to a real Chrome. The expected column is the HTML
// standard's; `rule` names the part of it, by section of html.spec.whatwg.org, or another standard's.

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
  {
    rule: '13.2.5.8: a page’s own <svg_> is no <svg>, and is found under its own name',
    html: page('<svg_>mine</svg_><style_>mine</style_><svg id="real"></svg><svg__>third</svg__>'),
    selector: 'svg, svg_, style',
    expected: [
      { tag: 'svg_', text: 'mine' },
      { tag: 'svg', attrs: { id: 'real' } },
    ],
  },
  {
    rule: 'CSS syntax 4.3.11: a name goes on past an escape, and past a letter outside ASCII',
    html: page(
      '<svg_:a>1</svg_:a><svg:a>2</svg:a><svg_é>3</svg_é><svgé>4</svgé><xésvg>5</xésvg><p class="5svg">6</p><p class="&quot;svg">7</p>',
    ),
    selector: 'svg\\:a, svgé, xésvg, .\\35 svg, .\\"svg',
    expected: [
      { tag: 'svg:a', text: '2' },
      { tag: 'svgé', text: '4' },
      { tag: 'xésvg', text: '5' },
      { tag: 'p', text: '6' },
      { tag: 'p', text: '7' },
    ],
  },
  {
    rule: '13.2.6.4.7: a <frame> outside a frameset holds nothing of what follows',
    html: page('<frame><p>one</p>'),
    selector: 'body > p',
    expected: texts('one'),
  },
  {
    rule: '13.2.6.5: inside an <svg> an <input> or a <source> holds what is written in it',
    html: page('<svg><source><g id="a"></g></source><input><g id="b"></g></svg>'),
    selector: 'source > g, input > g',
    expected: [{ attrs: { id: 'a' } }, { attrs: { id: 'b' } }],
  },
  {
    rule: 'selectors 6.1: a value holding both kinds of quote is matched as it is',
    html: page(
      `<p data-item='{"name":"it&#39;s","sku":"7"}'>a</p><p data-item="it's quot">b</p><p class="5&quot;x4'">c</p><p class="6&quot;x4'">d</p>`,
    ),
    selector: `[data-item*='"sku":"7"'], .\\35 \\"x4\\', .\\36 \\22 x4\\'`,
    expected: texts('a', 'c', 'd'),
  },
  {
    rule: 'CSS syntax 4.3.7: a quote in a selector is a quote, however it is escaped',
    // The last value is the character the offline matcher writes for a quote (`html-document.ts`).
    html: page(`<p title='"name"'>a</p><p title="\\&quot;">b</p><p title="\uFDD0">c</p>`),
    selector: `[title="\\22name\\000022"], [title='\\\\"'], [title='"']`,
    expected: texts('a', 'b'),
  },
  {
    rule: 'selectors 6.1: and no reference is read out of it, nor put into it',
    html: page(`<a title="&quot;'">a</a><a title="&amp;amp;">b</a><a title="&amp;">c</a>`),
    selector: '[title*="quot"], [title="&amp;"]',
    expected: texts('b'),
  },
];

export interface HtmlNameCase {
  readonly rule: string;
  readonly html: string;
  readonly selector: string;
  /** The accessible name of each match, in document order. */
  readonly names: readonly string[];
}

/** What a screen reader is told an element is called: `html-a11y.test.ts` and the same Chrome. */
export const HTML_NAME_CASES: readonly HtmlNameCase[] = [
  {
    rule: 'wai-aria 6.2.4: ids are parted by any run of white space, and an empty one is none',
    html: page(
      '<b id="a">A</b><b id="b">B</b><i aria-labelledby="a  b" role="link"></i><i aria-labelledby=" a\n\t" role="link"></i><i aria-labelledby=" " role="link" title="t"></i>',
    ),
    selector: 'i',
    names: ['A B', 'A', 't'],
  },
  {
    rule: 'infra 4.6: a no-break space is part of an id, and parts no two of them',
    html: page(
      '<b id="a">A</b><b id="a&nbsp;b">AB</b><i aria-labelledby="a&nbsp;b" role="link"></i><i aria-labelledby="a&nbsp;c" role="link" title="t"></i>',
    ),
    selector: 'i',
    names: ['AB', 't'],
  },
  {
    rule: '4.10.4: `for` names the first element with that id, and an empty one names none',
    html: page(
      '<label for="q">Search</label><label for="">Nobody</label><input id="q"><input id="q"><input id="">',
    ),
    selector: 'input',
    names: ['Search', '', ''],
  },
  {
    rule: '4.10.4: a label with no `for` names the first control inside it, and no other',
    html: page(
      '<label>Email <input type="hidden"><input></label><label>Name <input><input></label><label>Run <button>x</button><input></label>',
    ),
    selector: 'input:not([type="hidden"])',
    names: ['Email', 'Name', '', ''],
  },
  {
    rule: '4.10.4: a label with a `for` does not name the control it stands round',
    html: page(
      '<label for="b">Other <input id="a"></label><label for="c">Gone <input id="b"></label>',
    ),
    selector: 'input',
    names: ['', 'Other'],
  },
  {
    rule: 'accname 4.3.2: every label of a control is said, in document order',
    html: page(
      '<label for="q">One</label><label>Two <input id="q"></label><label for="q">Three</label>',
    ),
    selector: 'input',
    names: ['One Two Three'],
  },
];
