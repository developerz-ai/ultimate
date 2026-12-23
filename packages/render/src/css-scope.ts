/**
 * The class-scope rewrite of a CSS module: every class selector renamed, and the map of the names.
 * A scanner over CSS tokens in passes that each move forward once: strings, `url()`s and comments
 * out, then the text before each `{`, one selector list at a time.
 */

/** One CSS escape: up to six hex digits and the whitespace that ends them, or any other char. */
const ESCAPE = String.raw`\\[0-9a-fA-F]{1,6}[ \t\n]?|\\[^\n\r\f0-9a-fA-F]`;
const NAME_START = String.raw`(?:[A-Za-z_\u0080-\uffff]|${ESCAPE})`;
const NAME_CHAR = String.raw`(?:[\w\-\u0080-\uffff]|${ESCAPE})`;
/**
 * A class selector: a dot, then a whole CSS identifier — escapes included, so `.w-1\.5` is ONE
 * class, where `[\w-]*` split it into a scoped `w-1` and a stray `.5`. `0.5rem` cannot match: `5`
 * starts no identifier. Ahead of it, what holds a dot and names no class, consumed so the search
 * goes on after it: an escape outside a class (`#a\.b`), and a `::view-transition-*()` argument,
 * whose `.card` is the value of a `view-transition-class` declaration, which nothing renames.
 */
const CLASS_SELECTOR = new RegExp(
  String.raw`${ESCAPE}|::view-transition-[\w-]+\([^()]*\)|\.(-?${NAME_START}${NAME_CHAR}*|--${NAME_CHAR}*)`,
  'gi',
);
/**
 * The mask delimiter. NUL is the one byte CSS cannot contain, so the restore pass cannot mistake
 * a real declaration for a placeholder — a bare numeric marker would collide with `flex:1 1 0`.
 */
const NUL = '\u0000';
const MASKED = new RegExp(`${NUL}(\\d+)${NUL}`, 'g');
/** What may stand before a segment's first token: white space, and comments, masked by then. */
const LEADING = `^(?:\\s|${NUL}\\d+${NUL})*`;
const AT_RULE = new RegExp(`${LEADING}@`);
/** The one at-rule whose prelude is selectors. */
const AT_SCOPE = new RegExp(`${LEADING}@scope(?![\\w\\\\\\-\\u0080-\\uffff])`, 'i');
/** `--x:` opens a declaration wherever it stands (CSS Syntax 3), so a `{` after it is its value. */
const CUSTOM_PROPERTY = new RegExp(`${LEADING}--[^\\s:]*\\s*:`);

const GLOBAL_OPEN = ':global(';
const NAME_BYTE = /[\w\-\\\u0080-\uffff]/;

/** Where the string opened at `at` ends: past its quote, or at the raw newline that breaks it. */
function stringEnd(css: string, at: number): number {
  for (let i = at + 1; i < css.length; i += 1) {
    const char = css[i];
    if (char === '\\') i += css.startsWith('\r\n', i + 1) ? 2 : 1;
    else if (char === css[at]) return i + 1;
    else if (char === '\n') return i;
  }
  return css.length;
}

/**
 * Where the string, comment or unquoted `url()` opening at `at` ends (exclusive), or -1 when none
 * opens there. One that never closes runs to the end of the sheet, as it does in a browser. A
 * QUOTED `url("…")` is no token of its own: it is a function around a string, and the string is
 * masked when the scan reaches it — closed at its first `)`, a `rotate(90)` inside a `data:` URL
 * slipped every quote after it, and whole runs of rules shipped unscoped.
 */
function protectedEnd(css: string, at: number): number {
  const char = css[at];
  if (char === '"' || char === "'") return stringEnd(css, at);
  if (char === '/' && css[at + 1] === '*') {
    const close = css.indexOf('*/', at + 2);
    return close === -1 ? css.length : close + 2;
  }
  if ((char !== 'u' && char !== 'U') || css.slice(at, at + 4).toLowerCase() !== 'url(') return -1;
  if (at > 0 && NAME_BYTE.test(css[at - 1] ?? '')) return -1;
  let i = at + 4;
  while (/\s/.test(css[i] ?? '')) i += 1;
  if (css[i] === '"' || css[i] === "'") return -1;
  for (; i < css.length; i += 1) {
    if (css[i] === '\\') i += 1;
    else if (css[i] === ')') return i + 1;
  }
  return css.length;
}

/**
 * Strings, `url()` payloads and comments may contain a `.` that is not a class selector: each is
 * replaced by `mask(text)`. An escaped quote (`.a\"b`) opens nothing, so escapes are stepped over.
 */
function maskProtected(css: string, mask: (text: string) => string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '\\') {
      i += 1;
      continue;
    }
    const end = protectedEnd(css, i);
    if (end === -1) continue;
    out += css.slice(from, i) + mask(css.slice(i, end));
    from = end;
    i = end - 1;
  }
  return out + css.slice(from);
}

/** Where the parenthesis whose payload starts at `start` closes, or -1. */
function closingParen(text: string, start: number): number {
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') i += 1;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** A selector list split at its own commas, never at one inside a function or an escape. */
function splitList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i += 1) {
    const char = list[i];
    if (char === '\\') i += 1;
    else if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) {
      parts.push(list.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(list.slice(from));
  return parts;
}

/** Without the white space around it, which inside `:global( .x )` is no combinator. */
function trimmed(selector: string): string {
  const cut = selector.trim();
  // `\ ` is an escaped space, part of the name.
  return cut.endsWith('\\') ? selector.trimStart() : cut;
}

/**
 * Every `:global(<selector>)` in one prelude unwrapped to `<selector>`, each payload handed to
 * `keep` so the class rewrite that follows cannot touch it. `:global()` is CSS-MODULES syntax, not
 * CSS: emitted as written it is an unknown pseudo-class, and a browser drops the whole rule.
 *
 * The payload may be a list. `.t :global(th, td)` is `.t th,.t td`: unwrapped as text it was
 * `.t th, td`, a rule for every cell of the page. An unclosed wrapper is left exactly as written.
 */
function unwrapGlobal(prelude: string, keep: (selector: string) => string): string {
  if (!prelude.includes(GLOBAL_OPEN)) return prelude;
  return splitList(prelude)
    .flatMap((selector) => unwrapSelector(selector, keep))
    .join(',');
}

function unwrapSelector(selector: string, keep: (selector: string) => string): string[] {
  let branches = [''];
  let from = 0;
  let depth = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const char = selector[i];
    if (char === '\\') i += 1;
    else if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (char !== ':' || !selector.startsWith(GLOBAL_OPEN, i)) continue;
    const start = i + GLOBAL_OPEN.length;
    const close = closingParen(selector, start);
    if (close === -1) break;
    // The payload is unwrapped FIRST, so `:global(:global(.x))` yields `.x` — a wrapper left inside
    // the mask would be restored verbatim, and the browser would drop the rule after all.
    const payloads = splitList(unwrapGlobal(selector.slice(start, close), (inner) => inner)).map(
      (one) => keep(trimmed(one)),
    );
    const before = selector.slice(from, i);
    if (depth === 0) {
      branches = branches.flatMap((branch) => payloads.map((one) => branch + before + one));
    } else {
      // Inside another function's argument: the list as it stands where the wrapper IS the
      // argument, `:is()` where it is part of one, since `:not(.b.x),:not(.b.y)` is another rule.
      const list = payloads.join(',');
      const alone = /[(,]\s?$/.test(before) && /^\s?[),]/.test(selector.slice(close + 1));
      branches = branches.map(
        (branch) => branch + before + (alone || payloads.length === 1 ? list : `:is(${list})`),
      );
    }
    from = close + 1;
    i = close;
  }
  return branches.map((branch) => branch + selector.slice(from));
}

/**
 * `selectors` applied to every prelude that is a selector list — a qualified rule's, and
 * `@scope`'s — `other` to every other at-rule's (`@layer a.b`, `@media`, `@supports`), and nothing
 * to a declaration, which ends at `;` or `}`: a font's `local(Inter.Regular)` is not a class. The
 * strings, comments and `url()`s are masked by then, so only an escape can hide a brace.
 */
function inPreludes(
  css: string,
  selectors: (prelude: string) => string,
  other: (prelude: string) => string,
): string {
  let out = '';
  let start = 0;
  // Braces open inside a custom property's value, which is no rule's body.
  let value = 0;
  for (let at = 0; at < css.length; at += 1) {
    const char = css[at];
    if (char === '\\') {
      at += 1;
      continue;
    }
    if (char !== '{' && char !== '}' && char !== ';') continue;
    if (value > 0) {
      if (char === '{') value += 1;
      else if (char === '}') value -= 1;
      continue;
    }
    const segment = css.slice(start, at);
    if (char === '{' && CUSTOM_PROPERTY.test(segment)) {
      value = 1;
      continue;
    }
    if (char !== '{') out += segment;
    else
      out += AT_RULE.test(segment) && !AT_SCOPE.test(segment) ? other(segment) : selectors(segment);
    out += char;
    start = at + 1;
  }
  return out + css.slice(start);
}

/** A class name as `class=""` spells it: every CSS escape resolved, a bad code point as U+FFFD. */
function unescapeName(name: string): string {
  return name.replace(
    /\\([0-9a-fA-F]{1,6})[ \t\n]?|\\(.)/g,
    (_match, hex?: string, char?: string) => {
      if (hex === undefined) return char ?? '';
      const point = Number.parseInt(hex, 16);
      const valid = point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff);
      return String.fromCodePoint(valid ? point : 0xfffd);
    },
  );
}

/**
 * Rewrite every class selector to its scoped name and report the map. Done on the compiled CSS
 * rather than the SCSS source so mixins, `@extend` and interpolation have already produced their
 * final selectors — a rewrite before Sass runs would miss every class a mixin generates.
 */
export function scopeClasses(
  css: string,
  suffix: string,
): { readonly css: string; readonly classes: Record<string, string> } {
  const classes: Record<string, string> = {};
  const literals: string[] = [];
  const mask = (match: string): string => {
    literals.push(match);
    return `${NUL}${literals.length - 1}${NUL}`;
  };
  const unwrap = (prelude: string): string => unwrapGlobal(prelude, mask);
  const scope = (prelude: string): string =>
    unwrap(prelude).replace(CLASS_SELECTOR, (match: string, name?: string) => {
      if (name === undefined) return match;
      classes[unescapeName(name)] = `${unescapeName(name)}_${suffix}`;
      return `.${name}_${suffix}`;
    });
  // Strings and `url()` first, so a `:global(` inside a `content:` string is never unwrapped;
  // then each `:global()` payload joins the same mask and comes back unscoped.
  const scoped = inPreludes(maskProtected(css, mask), scope, unwrap);
  // Recursive: a `:global()` payload is masked AFTER the strings inside it were, so its literal
  // holds their placeholders — one pass restored `html[data-theme='light']` as
  // `html[data-theme=\0 0 \0]`, a selector that matched nothing. A literal only ever holds
  // placeholders with LOWER indexes than its own, so the recursion ends.
  const restore = (text: string): string =>
    text.replace(
      MASKED,
      // The mask is dense and index-addressed, so a miss is impossible; `??` only keeps
      // `noUncheckedIndexedAccess` honest.
      (_match, index: string) => restore(literals[Number(index)] ?? ''),
    );
  return { css: restore(scoped), classes };
}
