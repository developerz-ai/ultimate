// Single responsibility: the instant an inbound `Date:` header names, the same on every server.
// RFC 5322 §3.3 asks for a zone, so a header without one is out of spec and the RFC gives it no
// reading: UTC is this framework's. `new Date()` took the host's own, one message with two dates on
// two hosts.

/**
 * The zones `Date` reads: a name of RFC 5322 §4.3 anywhere (`12:34:56 PDT 2026`), ISO's `Z`, or an
 * offset, which only a time has before it: the `-2026` of `09-08-2026` is a year. Any other text
 * would be read in the host's own.
 */
const NAMES_ZONE = /\dZ$|\b(?:UTC?|GMT|[ECMP][SD]T)\b|:\d{2}(?:\.\d+)?(?:\s*[AP]M)?\s*[+-]\d/i;

/**
 * The value with a blank for each of its `(comments)`, nested ones too: `12:34:56 (CEST)` names no
 * zone, and `2026(note)12:34` is two words (RFC 5322 §3.2.2). One pass. Inside one a backslash quotes
 * the next character, so `\)` ends nothing. `undefined` where one never ends: what it holds is unknown.
 */
function withoutComments(value: string): string | undefined {
  let depth = 0;
  let kept = '';
  for (let at = 0; at < value.length; at += 1) {
    const char = value.charAt(at);
    if (char === '\\' && depth > 0) at += 1;
    else if (char === '(') {
      if (depth === 0) kept += ' ';
      depth += 1;
    } else if (char === ')' && depth > 0) depth -= 1;
    else if (depth === 0) kept += char;
  }
  if (depth > 0) return undefined;
  // `Date` takes no blank beside a colon, where a comment may stand as well.
  return kept.replaceAll(/\s+/g, ' ').replaceAll(/ ?: ?/g, ':').trim();
}

const instantOf = (text: string): Date | undefined => {
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at;
};

/** `undefined` for an absent header, and for one no instant can be read from (`12:34:56 CEST`). */
export function inboundDate(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const text = withoutComments(value);
  if (text === undefined) return undefined;
  if (NAMES_ZONE.test(text)) return instantOf(text);
  // ISO's `T` form takes a `Z` and no blank before it; the others take the name.
  return instantOf(`${text} UTC`) ?? instantOf(`${text}Z`);
}
