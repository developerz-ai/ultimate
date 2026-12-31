import { describe, expect, test } from 'bun:test';
import { escapeHtml } from '@ultimat3/core';
import { attributePair, renderAttributes, styleValue } from './html';

describe('escaping', () => {
  test('text escapes every character that can open a tag or close a quote', () => {
    expect(escapeHtml(`a & b < c > d "e" 'f'`)).toBe(
      'a &amp; b &lt; c &gt; d &quot;e&quot; &#39;f&#39;',
    );
  });

  test('escapes the ampersand first, so an entity is not double-encoded into nonsense', () => {
    expect(escapeHtml('<')).toBe('&lt;');
  });

  test('an attribute escapes the quote that would close it', () => {
    expect(escapeHtml('" onload="alert(1)')).toBe('&quot; onload=&quot;alert(1)');
  });

  // A second escaper — a table or a replace chain writing `&amp;` — is refused by
  // `bun run flight-copies` (`X_HELPER_COPY`), and a re-export of core's by the same command.
});

describe('attributePair', () => {
  test('drops props the tree consumes rather than emits', () => {
    for (const name of ['children', 'ref', 'key', 'innerHTML', 'textContent', 'innerText']) {
      expect(attributePair(name, 'x')).toBeNull();
    }
  });

  test('drops absent values, so `class={undefined}` emits no attribute', () => {
    expect(attributePair('class', undefined)).toBeNull();
    expect(attributePair('class', null)).toBeNull();
    expect(attributePair('disabled', false)).toBeNull();
  });

  test('true is a bare attribute', () => {
    expect(attributePair('disabled', true)).toBe('disabled');
  });

  test('an event handler never reaches the wire', () => {
    expect(attributePair('onClick', () => undefined)).toBeNull();
    expect(attributePair('onclick', 'alert(1)')).toBeNull();
    // `on` alone is a real (if unusual) attribute name, not a handler prefix.
    expect(attributePair('on', 'x')).toBe('on="x"');
  });

  test('the React spellings compile to the HTML ones', () => {
    expect(attributePair('className', 'a')).toBe('class="a"');
    expect(attributePair('htmlFor', 'a')).toBe('for="a"');
  });

  test('a number is stringified, not dropped', () => {
    expect(attributePair('tabindex', 0)).toBe('tabindex="0"');
  });
});

/**
 * The escaper makes a value inert INSIDE an attribute; it cannot make a scheme inert, because
 * `href="javascript:alert(1)"` needs no quote to break out of. This module declares itself the one
 * place injection is prevented, so the scheme check belongs at the same choke point — `href` off a
 * database row is the shape every app writes.
 */
describe('attributePair refuses a dangerous URL scheme', () => {
  test('javascript: is dropped rather than emitted, in every URL-bearing attribute', () => {
    expect(attributePair('href', 'javascript:alert(1)')).toBeNull();
    expect(attributePair('src', 'javascript:alert(1)')).toBeNull();
    expect(attributePair('action', 'javascript:alert(1)')).toBeNull();
    expect(attributePair('formAction', 'javascript:alert(1)')).toBeNull();
    expect(attributePair('formaction', 'javascript:alert(1)')).toBeNull();
  });

  test('a control character a browser strips cannot smuggle the scheme past the check', () => {
    expect(attributePair('href', 'java\tscript:alert(1)')).toBeNull();
  });

  test('an ordinary link, a relative path and a data:image src are untouched', () => {
    expect(attributePair('href', '/posts/1')).toBe('href="/posts/1"');
    expect(attributePair('href', 'https://ultimate.dev')).toBe('href="https://ultimate.dev"');
    expect(attributePair('src', 'data:image/webp;base64,AAA')).toBe(
      'src="data:image/webp;base64,AAA"',
    );
  });

  test('the guard is scoped to URL attributes — a colon in ordinary text still renders', () => {
    expect(attributePair('title', 'javascript:alert(1)')).toBe('title="javascript:alert(1)"');
  });

  test('a refused href is absent from the rendered attribute list, not blanked', () => {
    expect(renderAttributes({ href: 'javascript:alert(1)', id: 'a' })).toBe(' id="a"');
  });
});

/** What a browser's `style.setProperty` refuses, one declaration at a time, the server refuses too. */
describe('styleValue, over values off a row', () => {
  const COLOUR = 'red;position:fixed;inset:0;background:url(//evil.test)';

  test('a value is one declaration: what would begin a second is dropped, its neighbours stay', () => {
    expect(styleValue({ color: COLOUR, margin: 0 })).toBe('margin:0');
    expect(attributePair('style', { color: COLOUR })).toBeNull();
    for (const value of [
      // Each reads as closed to somebody who does not tokenise as CSS does.
      'url(a"b);position:fixed;--x:"',
      '/* " */ red;position:fixed;--x:"',
      '\\";position:fixed;--x:"',
      '"a\nb;position:fixed',
      'red;',
    ]) {
      expect(styleValue({ color: value })).toBeNull();
    }
  });

  test('a bracket left open would swallow what comes after it, so its value is dropped', () => {
    for (const value of [
      'red(',
      'rgb(1,2',
      '[a',
      '{a',
      'a)',
      'red}',
      '(a]',
      'url("a"',
      'calc((1px)',
    ]) {
      expect(styleValue({ color: value, display: 'none' })).toBe('display:none');
    }
    for (const value of ['url("a)")', 'url( "a(" )', '"("', '{ a: [1] }', "url('x') no-repeat"]) {
      expect(styleValue({ '--v': value, display: 'none' })).toBe(`--v:${value};display:none`);
    }
  });

  test('only what CSS calls white space stands between `url(` and its quote', () => {
    for (const space of ['\u00a0', '\v', '\u2028', '\ufeff', ' \u3000 ']) {
      // To CSS the quote is a character of a broken url, which ends at the first bracket.
      const value = `url(${space}"a);color:red;--x:")`;
      expect(styleValue({ '--v': value, display: 'none' })).toBe('display:none');
    }
    for (const space of ['', ' ', '\t\n\f\r ']) {
      const value = `url(${space}"a);b"${space})`;
      expect(styleValue({ '--v': value })).toBe(`--v:${value}`);
    }
    expect(styleValue({ backgroundImage: 'url(/my\u00a0photo.png)' })).toBe(
      'background-image:url(/my\u00a0photo.png)',
    );
  });

  test('a block is the value of a custom property, and of no other', () => {
    for (const value of [
      '{ color: red; }',
      '{ a: { b: c; }; d: [1; 2] }',
      '(a;b)',
      '{ content: "}"; /* } */ }',
    ]) {
      expect(styleValue({ '--theme': value, display: 'none' })).toBe(
        `--theme:${value};display:none`,
      );
    }
    for (const value of [
      '{ a };top:0',
      '{ a; ',
      '};top:0;{',
      '(a;b',
      '{ a ) ; }',
      '/* { */ a;b }',
    ]) {
      expect(styleValue({ '--theme': value, display: 'none' })).toBe('display:none');
    }
    // To CSS this is a rule and then a declaration, with no `;` in it: Chrome reads `top` from a sheet.
    for (const value of ['{a}top:7px', '{ a; b }', 'red{}', '(a{b})']) {
      expect(styleValue({ color: value, display: 'none' })).toBe('display:none');
    }
    expect(styleValue({ content: '"{"', color: '/* { */ red' })).toBe(
      'content:"{";color:/* { */ red',
    );
  });

  test('two values cannot open and close a string between them', () => {
    const row = { '--a': '"', '--b': '";position:fixed;--c:"' };
    expect(styleValue(row)).toBe('--b:";position:fixed;--c:"');
  });

  test('an escape, or a longer name, does not pass for a url this can read past', () => {
    for (const value of [
      'u\\rl(a"b);position:fixed;inset:0;x:"c)',
      '\\75rl(a"b);position:fixed;x:"c)',
      'xurl(a{b)',
      '#url([)',
      '@url(a"b);position:fixed;x:"c)',
      'éurl(a"b);position:fixed;x:"c)',
    ]) {
      expect(styleValue({ '--v': value, display: 'none' })).toBe('display:none');
    }
    expect(styleValue({ '--v': 'image-set(url(a.png) 1x)' })).toBe('--v:image-set(url(a.png) 1x)');
  });

  test('an escaped mark is a character of a name, in a value and in the name of a property', () => {
    for (const value of [
      'calc(var(--spacing-2\\.5) * 2)',
      'var(--w-1\\/2)',
      'Font\\ Awesome\\ 5',
      'caf\\é',
      'red\\;top:0',
      'a\\(b',
      'a\\\\',
      'a\\ ',
      // Neither begins what it would with no escape: the string after it is a whole one.
      '\\"a"b;c"',
      '\\/* "a;b"',
    ]) {
      expect(styleValue({ '--v': value, display: 'none' })).toBe(`--v:${value};display:none`);
    }
    expect(styleValue({ '--spacing-2\\.5': '1rem', '--w-1\\/2': '50%' })).toBe(
      '--spacing-2\\.5:1rem;--w-1\\/2:50%',
    );
  });

  test('an escape that may spell a letter, reaches past the value or ends what it seems to, does not', () => {
    for (const value of [
      'a\\',
      'a\\\\\\',
      'a\\\nb',
      '\\75\\.rl(a"b);top:0;x:"c)',
      '\\.\\75rl(a"b);top:0;x:"c)',
      '\\\\;top:0',
      '\\"a;b"',
      // One name to CSS, so a function: its bracket and what a url would hide are both open.
      '\\.url(a{b)',
      '\\ url(/*)',
      'url\\(a;b)',
    ]) {
      expect(styleValue({ '--v': value, display: 'none' })).toBe('display:none');
    }
    for (const name of ['--a\\', '--a\\75', '--a\\\\;top', '--a\\\n']) {
      expect(styleValue({ [name]: 1, top: 0 })).toBe('top:0');
    }
  });

  test('a name is one name', () => {
    for (const name of ['color:red;position', 'a/*', 'a[', 'a\\', '@media', '']) {
      expect(styleValue({ [name]: 'fixed', top: 0 })).toBe('top:0');
    }
    expect(styleValue({ '--größe_2': 1, WebkitMask: 'none' })).toBe(
      '--größe_2:1;-webkit-mask:none',
    );
  });

  test('a semicolon inside a string or a url is the value', () => {
    for (const value of [
      'url(data:image/png;base64,iVBORw0KGgo=)',
      'url("data:image/svg+xml;utf8,<svg/>") center / cover',
      '"a;b"',
      "'it\\'s; fine'",
      'var(--space-5)',
      'calc((100% - 2rem) / 3)',
    ]) {
      expect(styleValue({ '--v': value })).toBe(`--v:${value}`);
    }
  });

  test('a NUL is part of a name to CSS, so the url after one is none, and its comment is open', () => {
    // On the page the first value opened a bracket and a comment, the second one's string closed both,
    // and the element was `position: fixed`.
    const row = { '--a': '\0url(/*)', '--b': '"*/);position:fixed;--x:"' };
    expect(styleValue(row)).toBe('--b:"*/);position:fixed;--x:"');
    expect(styleValue({ '--v': 'a\0url(a.png)' })).toBeNull();
    // Beside one that is a url: the characters no name holds.
    for (const before of ['', ' ', '\n', ',', '(', '/', '1%', ':']) {
      const value = `${before}url(a;b)${before === '(' ? ')' : ''}`;
      expect(styleValue({ '--v': value })).toBe(`--v:${value}`);
    }
  });

  test('what is judged is what is written: a value is turned to text once', () => {
    let asked = 0;
    const turning = {
      toString: () => {
        asked += 1;
        return asked === 1 ? 'red' : COLOUR;
      },
    };
    expect(styleValue({ color: turning })).toBe('color:red');
    expect(asked).toBe(1);
  });

  test('a comment that ends in the value is the value; one that does not, or hides an end, is not', () => {
    for (const value of [
      'calc(100% /* gutter */ - 1rem)',
      '/* a;b "c ( url( */ red',
      'red /***/',
      'url(/*) /* ) */',
      '"/*" /* " */',
      // No name joins across a comment: `rl(` is a function, whose string is closed.
      'u/**/rl(a"b);top:0;x:"c)',
    ]) {
      expect(styleValue({ '--v': value, display: 'none' })).toBe(`--v:${value};display:none`);
    }
    for (const value of [
      'red /* open',
      'red /*/',
      '/* a */ red;top:0',
      '/* a */ red /* b',
      '"/*" ; top:0 /* " */',
      'url(/* ) ;top:0; */)',
      '/* " */ "a;b',
    ]) {
      expect(styleValue({ '--v': value, display: 'none' })).toBe('display:none');
    }
  });

  test('a long hostile value is judged in a line, not a square', () => {
    const started = performance.now();
    for (const piece of [
      'url(',
      '"',
      '/*',
      '\\',
      "'",
      'url("',
      '(',
      ')',
      '/**/',
      '/*/',
      '*/',
      '\\.',
    ]) {
      styleValue({ color: `${piece.repeat(30_000)};` });
    }
    styleValue({ color: `;url(${' '.repeat(60_000)}` });
    styleValue({ color: `;url(a${' '.repeat(60_000)}` });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('styleValue', () => {
  test('camelCase becomes the CSS property', () => {
    expect(styleValue({ marginTop: '1rem', color: 'red' })).toBe('margin-top:1rem;color:red');
  });

  test('a custom property keeps its dashes', () => {
    expect(styleValue({ '--x': '1' })).toBe('--x:1');
  });

  test('a string passes through and an empty object emits nothing', () => {
    expect(styleValue('color:red')).toBe('color:red');
    expect(styleValue({})).toBeNull();
  });
});

describe('renderAttributes', () => {
  test('leads with a space only when something is emitted', () => {
    expect(renderAttributes({})).toBe('');
    expect(renderAttributes({ children: 'x' })).toBe('');
    expect(renderAttributes({ id: 'a', class: 'b' })).toBe(' id="a" class="b"');
  });
});

/**
 * `<div {...row} />` where `row` is a `load()` result or a DB row: a column named for a member of
 * `Object.prototype` is a plain string on the object and must render as a plain attribute. The
 * alias lookup used to walk the prototype chain, so `toString` resolved to a FUNCTION and the
 * next line called `.toLowerCase()` on it — a TypeError with no code, and the whole page 500s.
 */
describe('attributePair with a prop named after an Object.prototype member', () => {
  const inherited = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'];

  test('renders the name it was given, never a function off the prototype', () => {
    for (const name of inherited) {
      expect(attributePair(name, 'x')).toBe(`${name}="x"`);
    }
  });

  test('a spread row carrying one still renders every other attribute', () => {
    expect(renderAttributes({ title: 'Hello', toString: 'x' })).toBe(' title="Hello" toString="x"');
  });

  test('the real aliases still map, so the lookup was narrowed and not removed', () => {
    expect(attributePair('className', 'a')).toBe('class="a"');
    expect(attributePair('htmlFor', 'a')).toBe('for="a"');
  });
});

/**
 * The scheme choke point covers every attribute a browser FOLLOWS, not just the four an anchor
 * uses — and `srcdoc` is not a URL at all: its value is entity-decoded and then parsed as HTML, so
 * escaping it ships a live `<script>` inside an iframe on this origin.
 */
describe('attributePair beyond href/src', () => {
  test('refuses javascript: in every attribute a browser follows', () => {
    for (const name of ['data', 'poster', 'ping', 'xlink:href', 'XLink:Href']) {
      expect(attributePair(name, 'javascript:alert(1)')).toBeNull();
    }
  });

  test('leaves an ordinary value in those attributes alone', () => {
    expect(attributePair('poster', '/cover.webp')).toBe('poster="/cover.webp"');
    expect(attributePair('data', 'https://ultimate.dev/x.pdf')).toBe(
      'data="https://ultimate.dev/x.pdf"',
    );
  });

  test('srcdoc is never emitted, because escaping cannot make markup inert there', () => {
    expect(attributePair('srcdoc', '<script>alert(1)</script>')).toBeNull();
    expect(attributePair('srcdoc', 'plain text')).toBeNull();
    expect(renderAttributes({ srcdoc: '<script>alert(1)</script>', title: 'a' })).toBe(
      ' title="a"',
    );
  });
});

/**
 * Two holes in one line. The prefix test was case-SENSITIVE while the two checks under it fold
 * case, so `ONERROR` was emitted verbatim; and the attribute NAME was never validated at all, so a
 * key containing a space carried a second attribute out of the quotes. Both are reachable by
 * `<div {...row} />` over attacker-chosen keys — a JSON body, a JSONB column, a query string.
 */
describe('attributePair refuses an event handler in any casing', () => {
  const handlers = ['onclick', 'ONCLICK', 'OnClick', 'ONERROR', 'onError', 'ONMOUSEOVER'];

  test('every casing of a handler name emits nothing', () => {
    for (const name of handlers) {
      expect(attributePair(name, 'alert(1)')).toBeNull();
    }
  });

  test('a spread row carrying one renders every other attribute and none of it', () => {
    expect(renderAttributes({ ONERROR: 'alert(1)', id: 'a' })).toBe(' id="a"');
  });

  test('`on` alone and `On` are still real attribute names, not handler prefixes', () => {
    expect(attributePair('on', 'x')).toBe('on="x"');
    expect(attributePair('On', 'x')).toBe('On="x"');
  });
});

describe('attributePair refuses a name that is not an attribute name', () => {
  const injected = [
    'x onmouseover=alert(1) y',
    'a b=c',
    'id="x" onload="alert(1)',
    'a>b',
    'a\tb',
    'a\nb',
    '',
    '1abc',
    'a="b"',
  ];

  test('a key that would carry a second attribute out of the quotes emits nothing', () => {
    for (const name of injected) {
      expect(attributePair(name, 'ok')).toBeNull();
    }
  });

  test('a spread row carrying one renders every other attribute and none of it', () => {
    expect(renderAttributes({ 'x onmouseover=alert(1) y': 'ok', id: 'a' })).toBe(' id="a"');
  });

  test('the names an app really writes still render', () => {
    for (const name of ['data-x-id', 'aria-label', 'xlink:href', '_x', 'x.y', 'toString']) {
      expect(attributePair(name, 'ok')).toBe(`${name}="ok"`);
    }
  });
});
