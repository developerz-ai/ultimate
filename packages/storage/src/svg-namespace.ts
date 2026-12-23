// Whether an XML body declares the SVG namespace, read in ONE forward pass: an upload is attacker
// input, sniffed on the event loop, so no byte may be looked at a number of times that grows with
// the body.

/**
 * `&#58;` and `&#x3a;` are `:` to an XML parser, so they are `:` to a scan too. The digit
 * run is UNBOUNDED because XML puts no cap on leading zeros (`&#x000000003a;` is `:`); the range is
 * checked on the value instead, and a reference past U+10FFFF stays as written, as it is not a
 * character a parser would produce.
 */
export const decodeCharacterReferences = (text: string): string =>
  text.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (whole, ref: string) => {
    const hex = ref[0] === 'x' || ref[0] === 'X';
    const digits = (hex ? ref.slice(1) : ref).replace(/^0+(?=.)/, '');
    if (digits.length > (hex ? 6 : 7)) return whole;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

const DOCTYPE = /<!doctype/i;
/** A named reference that is not one of XML's own five. Bounded: no DTD names one this long. */
const NAMED_REFERENCE = /&(?!(?:amp|lt|gt|quot|apos);|#)[^;\s&<]{1,64};/;
/** Encodings in which a byte below 0x80 is always that ASCII character. */
const ASCII_TRANSPARENT =
  /^(?:utf-?8|(?:us-)?ascii|iso[-_]?8859[-_]?\d+|latin\d|(?:windows|cp|x-cp)-?125\d|koi8-[ru]|macintosh)$/i;
const NON_ASCII = /[^\0-\x7f]/;

/**
 * Whether a parser may read characters here that this text does not show. Two ways in: a DOCTYPE
 * naming a DTD the browser ships (XHTML's) defines entities, so `&colon;` is `:` with no `<!ENTITY>`
 * in sight; and a declared multi-byte encoding lets one byte swallow the `]` or `<` after it, so a
 * section ends for the browser where it did not end for a UTF-8 reading.
 */
export function readsUnlikeItsText(text: string): boolean {
  if (NAMED_REFERENCE.test(text) && DOCTYPE.test(text)) return true;
  if (!text.trimStart().startsWith('<?xml')) return false;
  const declaration = text.slice(0, Math.max(0, text.indexOf('?>')));
  const encoding = /encoding[ \t\r\n]*=[ \t\r\n]*["']([^"']*)["']/i.exec(declaration)?.[1];
  return encoding !== undefined && !ASCII_TRANSPARENT.test(encoding.trim()) && NON_ASCII.test(text);
}

/** Constructs that hold no attributes: `[opening, closing]`. No opening starts another. */
const SKIPPED = [
  ['<!--', '-->'],
  ['<![CDATA[', ']]>'],
  ['<?', '?>'],
  ['</', '>'],
] as const;

// XML whitespace is only space, tab, CR and LF. JavaScript's \s also includes valid name
// characters such as U+FEFF.
const isSpace = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || char === '\r' || char === '\n';

const endsName = (char: string | undefined): boolean =>
  char === undefined || isSpace(char) || '=/<>"\''.includes(char);

const skipSpace = (text: string, from: number): number => {
  let at = from;
  while (isSpace(text[at])) at += 1;
  return at;
};

const skipName = (text: string, from: number): number => {
  let at = from;
  while (!endsName(text[at])) at += 1;
  return at;
};

const declaresSvg = (rawName: string, rawValue: string): boolean => {
  const name = decodeCharacterReferences(rawName);
  return (
    (name === 'xmlns' || /^xmlns:[^ \t\r\n:]+$/u.test(name)) &&
    decodeCharacterReferences(rawValue) === SVG_NAMESPACE
  );
};

/**
 * One start tag's attributes, from just past its name. A number is where the tag stops (its `>`,
 * a stray `<`, or the end of the text); `true` is a declaration found, or a quote that never
 * closes. What a parser would refuse here (a bare name, an unquoted value) is stepped over, never
 * re-read: `at` only moves forward.
 */
function scanAttributes(text: string, from: number): number | true {
  let at = from;
  for (;;) {
    at = skipSpace(text, at);
    const char = text[at];
    if (char === undefined || char === '>' || char === '<') return at;
    const nameEnd = skipName(text, at);
    if (nameEnd === at) {
      at += 1;
      continue;
    }
    const equals = skipSpace(text, nameEnd);
    if (text[equals] !== '=') {
      at = equals;
      continue;
    }
    const open = skipSpace(text, equals + 1);
    const quote = text[open];
    if (quote !== '"' && quote !== "'") {
      at = open;
      continue;
    }
    const close = text.indexOf(quote, open + 1);
    if (close === -1) return true;
    if (declaresSvg(text.slice(at, nameEnd), text.slice(open + 1, close))) return true;
    at = close + 1;
  }
}

/**
 * Whether an element of `text` is in the SVG namespace: an actual `xmlns` attribute, not the same
 * text inside a comment or another attribute's value.
 *
 * Where a parser and this scan could disagree, the answer is `true`. A DOCTYPE's internal subset
 * can default an attribute onto an element that never spells it (`<!ATTLIST … xmlns CDATA #FIXED`),
 * and can hold a `>` or a `<!--` that would end the scan's idea of it early, so a document with any
 * declaration is judged on whether it names the namespace at all; so is one cut inside a
 * comment or a quote.
 */
export function hasSvgNamespace(text: string, decoded = decodeCharacterReferences(text)): boolean {
  // A pre-filter, not a URL check: it can only answer "no" when the identifier is nowhere.
  if (!decoded.includes(SVG_NAMESPACE)) return false;
  let at = 0;
  for (;;) {
    const open = text.indexOf('<', at);
    if (open === -1) return false;
    const skipped = SKIPPED.find(([opening]) => text.startsWith(opening, open));
    if (skipped !== undefined) {
      const close = text.indexOf(skipped[1], open + skipped[0].length);
      if (close === -1) return true;
      at = close + skipped[1].length;
      continue;
    }
    if (text[open + 1] === '!') return true;
    const next = scanAttributes(text, skipName(text, open + 1));
    if (next === true) return true;
    at = next;
  }
}
