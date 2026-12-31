/**
 * HTML text and attribute serialization for the server renderer. The character table is
 * `@ultimat3/core`'s `escapeHtml`, imported from core by every render-* file: a second escaper is
 * how one of them ends up missing a character, and a missing character in an attribute is an
 * injection (`X_HELPER_COPY` refuses both a copy and a re-export).
 */

import { escapeHtml, safeUrl, URL_ATTRIBUTES } from '@ultimat3/core';
import type { JsxProps } from './jsx';

/** Elements that never carry children, so the writer must not emit a closing tag. */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/**
 * `<script>` and `<style>` hold RAW TEXT: a character reference is not decoded inside them, so
 * `escapeHtml` there would ship `&lt;` to a JS or CSS parser and corrupt the code without closing
 * the hole. What actually ends the element is `</` followed by its tag name, and — inside a script
 * only — `<!--` switches the tokenizer into the escaped state where the element's own `</script>`
 * no longer closes it and the rest of the document becomes script text.
 *
 * So the two sequences are made unwritable instead. `\/` and `\!` are the identity escape in a JS
 * string, a JS regex, a CSS string and a CSS url(), which is where a `</` in authored code lives;
 * outside a string neither `</` nor `<!--` is valid code in either language.
 */
export function escapeRawTextContent(value: string): string {
  return value.replaceAll('</', '<\\/').replaceAll('<!--', '<\\!--');
}

/**
 * The same element, when its content is JSON rather than code — `application/ld+json`, which is
 * built from route data and is therefore the path attacker text takes. JSON gets the total rule:
 * `<` is the same character to `JSON.parse`, so nothing survives that could spell `</script`
 * or `<!--`, and the body stays byte-for-byte valid JSON.
 *
 * Safe by construction because `<`, `>`, `&`, U+2028 and U+2029 can only occur INSIDE a JSON
 * string — no JSON structural token contains one — so every replacement lands where `\u` means
 * an escape. U+2028/U+2029 are legal in a JSON string and illegal in a JS one, and this content
 * is read back by both.
 */
export function escapeJsonContent(json: string): string {
  return json
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * `application/ld+json`, `application/json`, any `…+json`: the body is data, not code.
 *
 * The MIME parameter is cut before the suffix test, because a real document writes
 * `type="application/ld+json; charset=utf-8"` and that does not end in `json` — so the block built
 * from route data, which is the path attacker text takes, silently took the raw-text escaper
 * instead of the total one. `</` is escaped either way, so this was a weakened boundary rather than
 * a break-out; the JSON rule is total on purpose, and a `charset` is not a reason to leave it.
 */
export function carriesJson(declared: unknown): boolean {
  if (typeof declared !== 'string') return false;
  const [type = ''] = declared.split(';');
  return type.trim().toLowerCase().endsWith('json');
}

/**
 * JSX prop name → attribute name. Solid authors write the HTML spelling (`class`, `for`), but the
 * React spellings compile too, and an author who writes one and gets no attribute has a bug with
 * no error message.
 *
 * A `Map` like the two sets above, never a record: an object lookup walks the prototype chain, so
 * `<div {...row} />` with a column named `toString` resolved the alias to a FUNCTION and the URL
 * check below called `.toLowerCase()` on it — a bare TypeError, no code, no fix, and the page 500s.
 */
const ATTRIBUTE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['className', 'class'],
  ['htmlFor', 'for'],
]);

/** Props the tree consumes rather than emits: each is the element's content, not an attribute. */
const NON_ATTRIBUTES: ReadonlySet<string> = new Set([
  'children',
  'ref',
  'key',
  'innerHTML',
  'textContent',
  'innerText',
]);

/**
 * Attributes a browser FOLLOWS, beyond the four `@ultimat3/core` names for the anchor case. Kept
 * here rather than in `safe-url.ts` only because that file is another package's; the scheme check
 * is one rule and every attribute a scheme can execute from belongs under it. `data` is
 * `<object data>`, `poster` is `<video poster>`, `xlink:href` executes on click inside inline SVG,
 * and `ping` is a URL the browser POSTs to on activation.
 */
const URL_BEARING_ATTRIBUTES: ReadonlySet<string> = new Set([
  ...URL_ATTRIBUTES,
  'data',
  'ping',
  'poster',
  'xlink:href',
]);

/**
 * Attributes that carry MARKUP, not text or a URL, and are therefore never emitted. `srcdoc` is
 * entity-DECODED and then parsed as HTML, so an escaped `&lt;script&gt;` becomes a live
 * `<script>` inside the iframe — on this origin, with this session's cookie. Escaping cannot make
 * it inert, so the attribute is refused instead, the same way `innerHTML` above stays the one
 * explicit escape hatch rather than a prop anyone can spread in from a row.
 */
const REFUSED_ATTRIBUTES: ReadonlySet<string> = new Set(['srcdoc']);

/**
 * The only shape that can be written between `<div` and `>` without ending the attribute. A name
 * is not escaped anywhere — it is emitted verbatim before the `=` — so a key carrying a space
 * carries a whole second attribute with it: `{ 'x onmouseover=alert(1) y': 'ok' }` emitted a live
 * event handler out of an object KEY, which is `<div {...row} />` over a JSON body or a JSONB
 * column. Narrower than the HTML spec's name production on purpose: everything an app actually
 * writes (`data-*`, `aria-*`, `xlink:href`, a `__proto__`-named column) matches, and the refusal
 * is `null` — the same "emit nothing" this function already answers for a refused URL.
 */
const ATTRIBUTE_NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]*$/;

const isAttributeName = (name: string): boolean => ATTRIBUTE_NAME.test(name);

const cssProperty = (name: string): string =>
  name.startsWith('--') ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** A property's name and nothing else: with a `:`, a bracket or a comment in it, it is a declaration. */
const PROPERTY = /^(?:[-\w\u0080-\uffff]|\\[ -/:-@[-`{-~\u0080-\uffff])+$/;

/** Where a CSS value may begin something that reaches past it: a string, an escape, a comment, a url. */
const OPENS = /["'\\]|\/\*|url\(/i;

/**
 * Those begun and ended in the value, as CSS reads them, and a comment that never ends, taken whole to
 * be read once and told apart by its group. A `url(` that ends a longer name (`xurl(`) is a function,
 * whose brackets and strings count. Of the escapes outside both, one of a mark is a character of a name
 * (`--spacing-2\.5`); one of a letter or a digit is never closed, for it can spell the name of either:
 * `u\rl(a"b);position:fixed` is a url to CSS and was a string to this. White space is CSS's five, never
 * `\s`: a no-break space is a character of the url, and the quote after it opens no string.
 */
const CLOSED =
  /(\\[ -/:-@[-`{-~\u0080-\uffff])|\/\*[\s\S]*?(?:\*\/|($))|(?<![-\w#@]|\\[ -/:-@[-`{-~\u0080-\uffff]|[^\t\n\f\r -~])url\([\t\n\f\r ]*(?=["'])|(?<![-\w#@]|\\[ -/:-@[-`{-~\u0080-\uffff]|[^\t\n\f\r -~])url\([\t\n\f\r ]*(?:(?:[^"'()\\\t\n\f\r ]|\\[^\n\r\f])+[\t\n\f\r ]*)?\)|"(?:[^"\\\n\r\f]|\\[^\n\r\f])*"|'(?:[^'\\\n\r\f]|\\[^\n\r\f])*'/gi;

/**
 * Whether `value` is the value of ONE declaration. `style={{ color: row.colour }}` over a row holding
 * `red;position:fixed;inset:0` wrote three, where the same object set in a browser sets none: its
 * `setProperty` takes one value or nothing. A `;` inside a string, a bracket or a `url(data:…)` is the
 * value.
 */
function isOneValue(name: string, value: string): boolean {
  // A `url(` before a string keeps its bracket: the one that closes it is still in the value.
  const bare = OPENS.test(value)
    ? value.replace(CLOSED, (piece, escaped?: string, endless?: string) => {
        if (escaped !== undefined) return '_';
        if (endless !== undefined) return '/*';
        return /^url\([\t\n\f\r ]*$/i.test(piece) ? '(' : ' ';
      })
    : value;
  // `color:{a}top:0` is a rule and a declaration to CSS: only a custom property has a block for a value.
  if (!name.startsWith('--') && bare.includes('{')) return false;
  return !OPENS.test(bare) && isClosed(bare);
}

const OPENER: ReadonlyMap<string, string> = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);

/** Whether each bracket ends in the value, which CSS reads on past it, and no `;` stands outside one. */
function isClosed(value: string): boolean {
  const open: string[] = [];
  for (const mark of value.match(/[()[\]{};]/g) ?? []) {
    const opener = OPENER.get(mark);
    if (mark === ';') {
      if (open.length === 0) return false;
    } else if (opener === undefined) open.push(mark);
    else if (open.pop() !== opener) return false;
  }
  return open.length === 0;
}

/**
 * `{ marginTop: '1rem' }` → `margin-top:1rem`. A declaration that would not stay one is left out, as a
 * browser leaves it out. A string style is its author's whole and passes through untouched.
 */
export function styleValue(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return null;
  const parts = Object.entries(value as Record<string, unknown>)
    .filter(
      ([name, item]) =>
        PROPERTY.test(name) && item !== undefined && item !== null && item !== false,
    )
    // Text once: an object may say another thing when asked again, and what was judged is what is written.
    .map(([name, item]) => [name, String(item)] as const)
    .filter(([name, text]) => isOneValue(name, text))
    .map(([name, text]) => `${cssProperty(name)}:${text}`);
  return parts.length === 0 ? null : parts.join(';');
}

/**
 * `['card', open && 'open', { wide: true }]` → `card open wide`: what Solid's `class` takes, a list,
 * an object of names, and either inside the other. A later word on a name is the last one.
 */
export function classValue(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return String(value);
  const names = new Map<string, boolean>();
  const read = (item: unknown): void => {
    if (Array.isArray(item)) for (const one of item) read(one);
    else if (typeof item === 'object' && item !== null) {
      for (const [name, on] of Object.entries(item)) names.set(name, Boolean(on));
    } else if (typeof item === 'string' || typeof item === 'number') names.set(String(item), true);
  };
  read(value);
  const on = [...names].filter(([name, shown]) => shown && name !== '').map(([name]) => name);
  return on.length === 0 ? null : on.join(' ');
}

/**
 * What a prop NAME means, decided once: the name every check below reads off is a pure function of
 * the string, and a big page asks the same five names a million times. `null` = never emitted.
 */
interface NameVerdict {
  readonly attribute: string;
  readonly kind: 'plain' | 'style' | 'class' | 'url';
  /** The lowercased spelling `safeUrl` is keyed on. */
  readonly folded: string;
}

function judgeName(name: string): NameVerdict | null {
  if (NON_ATTRIBUTES.has(name)) return null;
  if (!isAttributeName(name)) return null;
  // Folded, because HTML attribute names are case-insensitive and the two checks below already
  // fold: `ONERROR="alert(1)"` went out on the wire off a spread row for as long as this line was
  // `name.startsWith('on')`.
  if (name.length > 2 && name.toLowerCase().startsWith('on')) return null;
  const attribute = ATTRIBUTE_ALIASES.get(name) ?? name;
  const folded = attribute.toLowerCase();
  if (REFUSED_ATTRIBUTES.has(folded)) return null;
  if (attribute === 'style' || attribute === 'class') return { attribute, kind: attribute, folded };
  return { attribute, kind: URL_BEARING_ATTRIBUTES.has(folded) ? 'url' : 'plain', folded };
}

/**
 * Bounded: a name can come off a spread row (`<div {...row} />`), so the set of names is the
 * data's, not the code's. Past the cap a name is judged every time — correct, only slower.
 */
const NAME_CACHE_MAX = 1024;
const nameCache = new Map<string, NameVerdict | null>();

function verdictOf(name: string): NameVerdict | null {
  const cached = nameCache.get(name);
  if (cached !== undefined || nameCache.has(name)) return cached ?? null;
  const verdict = judgeName(name);
  if (nameCache.size < NAME_CACHE_MAX) nameCache.set(name, verdict);
  return verdict;
}

/**
 * One prop → one attribute string, or `null` when it emits nothing. Event handlers are dropped
 * rather than stringified: the server has no listeners, and `onclick="function(){…}"` would ship
 * a broken inline handler that looks like it works.
 */
export function attributePair(name: string, value: unknown): string | null {
  if (value === undefined || value === null || value === false) return null;
  if (typeof value === 'function') return null;
  const verdict = verdictOf(name);
  if (verdict === null) return null;
  const { attribute } = verdict;
  if (value === true) return attribute;
  if (verdict.kind === 'style') {
    const style = styleValue(value);
    return style === null ? null : `style="${escapeHtml(style)}"`;
  }
  if (verdict.kind === 'class') {
    const names = classValue(value);
    return names === null ? null : `class="${escapeHtml(names)}"`;
  }
  const text = typeof value === 'string' ? value : String(value);
  // Escaping makes a value inert inside the quotes; it cannot make a SCHEME inert, because
  // `href="javascript:alert(1)"` never leaves them. One choke point for both, here, because this
  // module is the single place injection is prevented and an href off a database row is the shape
  // every app writes. A refused URL emits no attribute at all — an anchor with no `href` is inert
  // and still renders its text, where a blanked one is a live link nobody checked.
  if (verdict.kind === 'url') {
    const url = safeUrl(text, verdict.folded);
    if (url === null) return null;
    return `${attribute}="${escapeHtml(url)}"`;
  }
  return `${attribute}="${escapeHtml(text)}"`;
}

/**
 * Own enumerable keys, as `Object.entries` gave, without building a pair array per element: on a
 * 50k-row page that allocation was the walker's single largest cost (plan 101 slice 14 P1).
 */
export function renderAttributes(props: JsxProps): string {
  let out = '';
  for (const name in props) {
    if (!Object.hasOwn(props, name)) continue;
    const pair = attributePair(name, props[name]);
    if (pair !== null) out += ` ${pair}`;
  }
  return out;
}
