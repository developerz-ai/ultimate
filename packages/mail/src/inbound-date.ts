// Single responsibility: the instant an inbound `Date:` header names, the same on every server.
// `new Date()` reads a time with no zone in the host's own, so one message had two dates on two
// hosts; RFC 5322 §4.3 reads it as `-0000`, UTC.

/**
 * Ends in a time that no zone follows. `Sun Aug  9 12:34:56 2026`, what `date` prints, holds the year
 * there. The blank or `T` before the hour keeps the minutes of `+02:00` from reading as a time.
 */
const ENDS_WITHOUT_ZONE = /(?:^|[\sT])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s+\d{4})?$/;

/** The value less its `(comments)`, nested ones too: `12:34:56 (CEST)` names no zone. One pass. */
function withoutComments(value: string): string {
  let depth = 0;
  let kept = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    else if (char === ')' && depth > 0) depth -= 1;
    else if (depth === 0) kept += char;
  }
  return kept.trim();
}

const instantOf = (text: string): Date | undefined => {
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at;
};

/** `undefined` for an absent header, and for one no instant can be read from (`12:34:56 CEST`). */
export function inboundDate(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const text = withoutComments(value);
  if (!ENDS_WITHOUT_ZONE.test(text)) return instantOf(text);
  // ISO's `T` form takes a `Z` and no blank before it; the others take the name.
  return instantOf(`${text} UTC`) ?? instantOf(`${text}Z`);
}
