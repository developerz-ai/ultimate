// An amount in a form's text box: `19.99` for $19.99, as the list beside it shows the price, in the
// operator's own locale. `@ultimat3/money` writes it and reads it back, never a float; what is
// stored is the same `{ minor, currency }` as ever.

import { UltimateError } from '@ultimat3/core';
import {
  amountRefusal,
  exponentOf,
  formatMoneyDecimal,
  isMoney,
  isValidCurrency,
  type Money,
  parseAmount,
} from '@ultimat3/money';
import { numeric } from '@ultimat3/schema';
import type { ValidationIssue } from './validate';

export interface AmountText {
  readonly text: string;
  /** Money only: the currency posted beside the amount. */
  readonly currency?: string;
  /**
   * Money only: how the amount is written. A LOCALE is decimal text as that locale writes it
   * (`de-DE`), at more places than the currency's where it names them (`de-DE:6`). A number, or
   * nothing, is MINOR UNITS at that scale: what a form 33.2.0 or earlier drew posts, and a script.
   *
   * One posted name for both, so neither version takes one notation for the other: a server from
   * before finds a locale where it wants a number and refuses the post, where the amount alone
   * would have made its `25` 25 cents.
   */
  readonly scale?: string;
}

/** A locale, and the places beside it. A number alone is not one: that is minor units. */
const WRITTEN = /^([A-Za-z][A-Za-z0-9-]*)(?::(\d{1,2}))?$/;

/** The locale `given` is written in, or `undefined` for minor units. */
export const writtenIn = (given: AmountText): string | undefined =>
  WRITTEN.exec(given.scale ?? '')?.[1];

/** The currency's own places go without saying, and an amount held at FEWER may be typed at them. */
const notationOf = (locale: string, currency: string, scale: number | undefined): string =>
  scale === undefined || (isValidCurrency(currency) && scale <= exponentOf(currency))
    ? locale
    : `${locale}:${String(scale)}`;

/**
 * An amount as its box holds it: what the list shows, less the symbol and the grouping. In minor
 * units where no locale is named, and for a currency nobody registered, whose places are unknown.
 */
export function amountText(
  value: Money | null,
  currency: string,
  locale: string | undefined,
): AmountText {
  if (locale === undefined || (currency !== '' && !isValidCurrency(currency))) {
    return {
      text: value === null ? '' : String(value.minor),
      currency,
      ...(value?.scale === undefined ? {} : { scale: String(value.scale) }),
    };
  }
  return {
    text: value === null ? '' : formatMoneyDecimal(value, locale),
    currency,
    scale: notationOf(locale, currency, value?.scale),
  };
}

/** Decimal text → the amount, or the refusal saying why it is none. `undefined`: minor units. */
function written(given: AmountText): Money | UltimateError | undefined {
  const [, locale, places] = WRITTEN.exec(given.scale ?? '') ?? [];
  if (locale === undefined) return undefined;
  try {
    return parseAmount(given.text, {
      currency: given.currency ?? '',
      locale,
      ...(places === undefined ? {} : { scale: Number(places) }),
    });
  } catch (error) {
    // Every part of it came off a form, the locale and the places included.
    if (error instanceof UltimateError) return error;
    throw error;
  }
}

/** What a post that names no locale may carry: whole minor units, and no other spelling of them. */
const WHOLE = /^-?\d+$/;

/** `25.00` minor units is somebody's $25, not 25 cents: it is refused, and never read as `25`. */
const wholeOf = (raw: string): unknown => (WHOLE.test(raw.trim()) ? numeric(raw.trim()) : raw);

/**
 * The money value a box's text means. Text that is no amount is handed on as the bare text, for the
 * entity's schema to refuse: beside a currency it would not be, an entity reads `minor: '25'`.
 */
export function amountOf(given: AmountText): unknown {
  const read = written(given);
  if (read !== undefined) return read instanceof UltimateError ? given.text : read;
  const { scale } = given;
  const minor = wholeOf(given.text);
  if (!Number.isSafeInteger(minor)) return given.text;
  return {
    minor,
    currency: given.currency ?? '',
    ...(scale === undefined ? {} : { scale: numeric(scale) ?? scale }),
  };
}

/** An amount as the box now reads one, for the refusal that asks for it again. */
const sampleOf = (currency: string, locale: string): string =>
  amountText({ minor: 1999, currency }, currency, locale).text;

/** What an issue says, whichever box it is about. */
export type AmountProblem = Omit<ValidationIssue, 'path'>;

/**
 * Why a typed amount could not be read. Decimal text is refused with the reason of the parser that
 * tried: a sentence of the framework's catalogs, `message` staying the parser's English for whoever
 * reads the issue and not the screen. Minor units are refused by naming the notation of the box in
 * `locale`, which is not the one they were typed in: "a whole number of minor units" beside a box of
 * dollars asked for 2500 dollars.
 */
export function amountProblem(given: AmountText, locale: string): AmountProblem | undefined {
  const read = written(given);
  if (read instanceof UltimateError) {
    const refusal = amountRefusal(read);
    if (refusal === undefined) return { message: read.cause };
    return {
      message: read.cause,
      messageKey: `money.refused.${refusal.reason}`,
      messageValues: refusal.values,
    };
  }
  if (read !== undefined || isMoney(amountOf(given))) return undefined;
  const currency = given.currency ?? '';
  const sample = sampleOf(currency === '' ? 'USD' : currency, locale);
  return {
    message: `this amount came in minor units, as a form opened before an update sends it, and is not a whole number of them. Nothing was saved: type it as this box shows it now, for example ${sample}`,
    messageKey: 'admin.error.amount-minor-units',
    messageValues: { sample },
  };
}

/**
 * What a refused post draws in the box again: the text as it was typed, still read the way it was
 * typed. Minor units are drawn as the money they mean, because this box is read as decimals, and
 * `undefined` where they mean none: the box then holds the stored amount, or nothing. Left there,
 * `2,500` typed as cents would be sent again as dollars.
 */
export function redrawnAmount(typed: AmountText, locale: string): AmountText | undefined {
  if (writtenIn(typed) !== undefined) return typed;
  const currency = typed.currency ?? '';
  const meant = amountOf(typed);
  if (isMoney(meant)) return amountText(meant, currency, locale);
  const empty = amountText(null, currency, locale);
  if (typed.text.trim() === '') return empty;
  return writtenIn(empty) === undefined ? { ...empty, text: typed.text } : undefined;
}
