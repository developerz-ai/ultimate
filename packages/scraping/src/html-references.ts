// Character references (`&amp;`, `&euro;`, `&#8217;`) back to characters, as the HTML standard's
// "consume a character reference" does it, so an offline read answers `Fish & Chips €5` and an
// address that can be fetched.

/** The names HTML also reads with no semicolon. The standard's list, which cannot grow. */
const LEGACY: ReadonlySet<string> = new Set(
  (
    'AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT ' +
    'Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN ' +
    'Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring atilde auml brvbar ' +
    'ccedil cedil cent copy curren deg divide eacute ecirc egrave eth euml frac12 frac14 frac34 gt ' +
    'iacute icirc iexcl igrave iquest iuml laquo lt macr micro middot nbsp not ntilde oacute ocirc ' +
    'ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo reg sect shy sup1 sup2 sup3 ' +
    'szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml'
  ).split(' '),
);
const LONGEST_LEGACY = 6;

/** Names already looked up, the unknown ones too. The page chooses them, so the map has a limit. */
const known = new Map<string, string | undefined>();
const MAX_KNOWN = 4_096;

/**
 * `&name;`, or `undefined` when the standard has no such name. Bun's own markdown parser holds the
 * standard's whole table (2,125 names), so this package does not carry a second copy of it.
 */
function named(name: string): string | undefined {
  if (known.has(name)) return known.get(name);
  let text = '';
  // Between two letters: alone, `&nbsp;` and `&NewLine;` are the blank edge of a paragraph.
  Bun.markdown.render(`x&${name};x`, {
    text: (piece) => {
      text += piece;
      return piece;
    },
  });
  if (known.size >= MAX_KNOWN) known.clear();
  const found = text === `x&${name};x` ? undefined : text.slice(1, -1);
  known.set(name, found);
  return found;
}

/** `&#128;` to `&#159;` name windows-1252's characters, which is what a browser shows (`€`). */
const WINDOWS_1252 = new TextDecoder('windows-1252');

const numbered = (point: number): string => {
  if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return '\uFFFD';
  return point >= 0x80 && point <= 0x9f
    ? WINDOWS_1252.decode(Uint8Array.of(point))
    : String.fromCodePoint(point);
};

/**
 * The name `letters` begins with, `closed` by a `;` or not: its text, and how many characters behind
 * the `&` it took, that `;` included. Without one only the `LEGACY` names are names.
 */
export function namedReference(
  letters: string,
  closed: boolean,
): { readonly text: string; readonly took: number } | undefined {
  const exact = closed ? named(letters) : undefined;
  if (exact !== undefined) return { text: exact, took: letters.length + 1 };
  for (let end = Math.min(letters.length, LONGEST_LEGACY); end >= 2; end -= 1) {
    const legacy = letters.slice(0, end);
    if (LEGACY.has(legacy)) return { text: named(legacy) ?? '', took: end };
  }
  return undefined;
}

/** No name of the standard is longer than 31 characters. */
const REFERENCE = /&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([a-zA-Z][a-zA-Z0-9]{1,30})(;?))/g;

/**
 * One pass, so a decoded `&` never opens another reference: `&amp;lt;` is the text `&lt;`.
 * `inAttribute`: a name with no semicolon that runs on into a letter, a digit or `=` stays as
 * written, which is what keeps `?a=1&copy=2` one address.
 */
export function decodeReferences(text: string, inAttribute: boolean): string {
  if (!text.includes('&')) return text;
  return text.replace(
    REFERENCE,
    (
      whole: string,
      decimal: string | undefined,
      hex: string | undefined,
      name: string | undefined,
      semicolon: string | undefined,
      at: number,
    ) => {
      if (decimal !== undefined) return numbered(Number.parseInt(decimal, 10));
      if (hex !== undefined) return numbered(Number.parseInt(hex, 16));
      const found = name === undefined ? undefined : namedReference(name, semicolon === ';');
      if (found === undefined) return whole;
      const open = name !== undefined && found.took <= name.length;
      if (inAttribute && open && /[a-zA-Z0-9=]/.test(text[at + 1 + found.took] ?? '')) return whole;
      return found.text + whole.slice(1 + found.took);
    },
  );
}
