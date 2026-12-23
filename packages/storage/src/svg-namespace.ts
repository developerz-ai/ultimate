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

/** Constructs that hold no attributes: `[opening, closing]`, longest opening first. */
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
export function hasSvgNamespace(text: string): boolean {
  if (!decodeCharacterReferences(text).includes(SVG_NAMESPACE)) return false;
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
    const nameEnd = skipName(text, open + 1);
    if (nameEnd === open + 1) {
      at = nameEnd;
      continue;
    }
    const next = scanAttributes(text, nameEnd);
    if (next === true) return true;
    at = next;
  }
}
