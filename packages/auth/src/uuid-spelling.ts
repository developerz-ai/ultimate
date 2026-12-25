// Single responsibility: an id somebody handed over, in the one spelling Postgres' `uuid` answers with. A
// string that type refuses is an account that does not exist, never a failed statement.

/**
 * What Postgres's `uuid` input reads: 32 hex digits in either case, a hyphen allowed after any
 * group of four, the whole optionally in braces (`{…}`). The capture is the digits without braces.
 */
const UUID_INPUT = /^\{?([0-9a-f]{4}(?:-?[0-9a-f]{4}){7})\}?$/i;

/**
 * An id in the one spelling Postgres answers with — lowercase 8-4-4-4-12 — or `null` for a string
 * the `uuid` type would refuse. Braces must pair, as they must for Postgres.
 */
export const canonicalUuid = (id: string): string | null => {
  const match = UUID_INPUT.exec(id);
  if (match === null || id.startsWith('{') !== id.endsWith('}')) return null;
  const hex = (match[1] ?? '').replaceAll('-', '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
