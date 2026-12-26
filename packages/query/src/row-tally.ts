// Single responsibility: what one read's row rule did about its rows, taken together. An error about
// one row leaves that row out; a rule that threw on more rows than it let through fails the read, and
// an answer a row was left out of is served and never kept.

import { InternalError, isUltimateError } from '@ultimat3/core';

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

/**
 * One read's rows, as its rule answered: `queryRowAdmitted` writes it, and whoever read the rows
 * asks it once the last one was asked about. One tally per read, never per row.
 */
export class RowTally {
  #admitted = 0;
  #failed = 0;
  #first: { readonly error: unknown } | undefined;
  #refused = 0;

  /** The rule said yes or no to a row. `true` for the first it said that about. */
  answered(admitted: boolean): boolean {
    if (admitted) this.#admitted += 1;
    else this.#refused += 1;
    return (admitted ? this.#admitted : this.#refused) === 1;
  }

  /** The rule threw an error about a row, which is left out. `true` for the first. */
  threw(error: unknown): boolean {
    this.#failed += 1;
    this.#first ??= { error };
    return this.#failed === 1;
  }

  /** Rows it threw on. */
  get failed(): number {
    return this.#failed;
  }

  /**
   * It is the rule, not a row: it threw on more rows than it let through. A row it refused says
   * nothing for it, since a rule may refuse before it comes to the part that fails, and a list of
   * the few it happened to answer about would read as "there are no others".
   */
  get undecided(): { readonly error: unknown } | undefined {
    return this.#failed > this.#admitted ? this.#first : undefined;
  }

  /** The rows it let through, once it was asked about all of them. Raises when it is `undecided`. */
  settle(rows: readonly object[]): readonly object[] {
    if (this.undecided !== undefined) throw this.undecided.error;
    if (this.#failed > 0) short.add(rows);
    return rows;
  }
}

const short = new WeakSet<readonly object[]>();

/** Whether a row the rule threw on was left out of `rows`, an answer or a page as `settle` gave it. */
export const isShort = (rows: readonly object[]): boolean => short.has(rows);

/** Carries a short answer past every store: none keeps a rejection, and each joiner is handed it. */
class ShortAnswer extends InternalError {
  constructor(readonly rows: readonly object[]) {
    super({
      cause: 'a row was left out of this read, so its answer is served and not kept',
      fix: "readUnkept(() => …)   # from './row-tally', around the read: it answers with the rows",
    });
  }
}

/** `rows` for a store to keep, unless a row was left out of them. Inside `readUnkept` alone. */
export function keepable(rows: readonly object[]): readonly object[] {
  if (isShort(rows)) throw new ShortAnswer(rows);
  return rows;
}

/** A read through the stores, answered with its rows whether or not they may be kept. */
export async function readUnkept(
  read: () => Promise<readonly object[]>,
): Promise<readonly object[]> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ShortAnswer) return error.rows;
    throw error;
  }
}
