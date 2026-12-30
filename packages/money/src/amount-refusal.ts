// Single responsibility: why a typed amount was refused, as data. `parseAmount` raises it and
// `amountRefusal` reads it back, so a form says it in the reader's language: the framework's
// catalogs hold one sentence per reason, `money.refused.<reason>`, filled with `values`.

import { isJsonObject, isUltimateError } from '@ultimat3/core/page';
import { MoneyError } from './errors';

/**
 * Every reason, and the values its sentence names. A slug is a catalog key an app may override, so
 * it is stable once shipped; a new one goes into all four framework catalogs
 * (`amount-refusal.test.ts` compares the two lists).
 */
export const AMOUNT_REFUSALS = {
  /** Not a string at all: a JSON body's number, `null`. */
  notText: [],
  noDigits: [],
  /** A character the locale does not use in a number. */
  unexpectedMark: ['mark'],
  repeatedDecimalMark: ['mark'],
  groupAfterDecimalMark: ['mark'],
  /** Separators where the locale's own grouping puts none: `1.5` in `de-DE`. */
  misplacedGroupMark: ['mark'],
  /** A minus inside the accounting parentheses that already say negative. */
  secondSign: ['mark'],
  tooManyDecimals: ['digits', 'places', 'currency'],
  tooLarge: [],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type AmountRefusalReason = keyof typeof AMOUNT_REFUSALS;

/** Why `parseAmount` refused: `t(`money.refused.${reason}`, values)` is the sentence. */
export interface AmountRefusal {
  readonly reason: AmountRefusalReason;
  /** What the sentence names: the character that stopped the read, or the digit counts. */
  readonly values: Readonly<Record<string, string | number>>;
}

/** A character no page shows — a control, a bidi mark, a joiner, an unpaired surrogate — by its number. */
const UNSEEN = /^[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]$/u;

/** `mark` as a sentence can show it: itself, or `U+0007` where it would draw nothing. */
export const shownMark = (mark: string): string =>
  UNSEEN.test(mark)
    ? `U+${(mark.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`
    : mark;

export interface AmountRefusalInit extends AmountRefusal {
  readonly text: unknown;
  readonly locale: string;
  readonly currency: string;
  /** The same reason in the developer's English: the `cause:` a log line carries. */
  readonly said: string;
}

/** The `X_MONEY_INPUT_INVALID` a refused text earns, carrying its reason in `meta`. */
export const amountRefused = (init: AmountRefusalInit): MoneyError =>
  new MoneyError({
    code: 'X_MONEY_INPUT_INVALID',
    cause: `the amount typed could not be read as ${init.currency} in ${init.locale}: ${init.said}`,
    fix: `parseAmount(text, { currency: '${init.currency}', locale: '${init.locale}' })   # re-prompt the person for the amount; nothing was rounded or guessed`,
    meta: {
      locale: init.locale,
      currency: init.currency,
      length: typeof init.text === 'string' ? init.text.length : 0,
      reason: init.reason,
      values: init.values,
    },
  });

const isReason = (value: unknown): value is AmountRefusalReason =>
  typeof value === 'string' && Object.hasOwn(AMOUNT_REFUSALS, value);

/**
 * `amountRefusal(error)` → `{ reason: 'tooManyDecimals', values: { digits: 3, places: 2, … } }` for
 * the error `parseAmount` threw, `undefined` for anything else. Read off the error's `code` and
 * `meta`, never its class, so a second copy of this package in the process answers the same.
 */
export function amountRefusal(error: unknown): AmountRefusal | undefined {
  if (!isUltimateError(error) || error.code !== 'X_MONEY_INPUT_INVALID') return undefined;
  const reason = error.meta?.['reason'];
  const given = error.meta?.['values'];
  if (!isReason(reason) || !isJsonObject(given)) return undefined;
  const values: Record<string, string | number> = {};
  for (const name of AMOUNT_REFUSALS[reason]) {
    const value = given[name];
    // Without one of them the sentence would print its own placeholder at the person.
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    values[name] = value;
  }
  return { reason, values };
}
