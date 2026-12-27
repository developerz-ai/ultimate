// Single responsibility: whether an error a rule threw is about the row it was asked about, or about
// who asks and where. `or()` raises the second over the first, and a read leaves out a row for the
// first alone: one list, or the two would come to disagree.

import { isUltimateError } from '@ultimat3/core';

/** What a value in a row raises out of the framework's pure packages, `money`, `time` and `schema`. */
const ROW_CODES: ReadonlySet<string> = new Set([
  'X_CURRENCY_MISMATCH',
  'X_CURRENCY_UNKNOWN',
  'X_INSTANT_INVALID',
  'X_MONEY_INPUT_INVALID',
  'X_MONEY_NOT_INTEGER',
  'X_VALIDATION_FAILED',
]);
/** What the runtime raises over a value: a property of nothing, a date or a JSON text that is none. */
const ROW_ERRORS = [TypeError, RangeError, SyntaxError, URIError] as const;

/**
 * Whether an error a rule threw is about the row it was asked about. A closed list: any other says
 * who asks, or where (a fact or a service this process has not, a closed database, an abort), and a
 * list that is short for that reason reads as "there is none" to the code that acts on it.
 */
export const isAboutRow = (error: unknown): boolean =>
  isUltimateError(error)
    ? ROW_CODES.has(error.code)
    : ROW_ERRORS.some((known) => error instanceof known);
