// The two halves of an editable amount: what `formatMoneyDecimal` puts in the box, `parseAmount`
// reads back to the same amount, for zero, two and three places, in the locale's own notation.

import { describe, expect, test } from 'bun:test';
import { formatMoneyDecimal } from './format';
import { fromMinor, type Money } from './money';
import { parseAmount } from './parse-input';

const LOCALES = [
  'en-US',
  'de-DE',
  'fr-FR',
  'sv-SE',
  'pt-BR',
  'hi-IN',
  'ar-EG',
  'he-IL',
  'fa-IR',
  // The price's decimal mark is not the plain number's.
  'fr-CH',
  'en-DE',
];

const reread = (amount: Money, locale: string): Money =>
  parseAmount(formatMoneyDecimal(amount, locale), {
    locale,
    currency: amount.currency,
    ...(amount.scale === undefined ? {} : { scale: amount.scale }),
  });

describe('unit · the text of an editable amount', () => {
  test.each(LOCALES)('%s: every amount reads back as itself', (locale) => {
    for (const currency of ['JPY', 'EUR', 'USD', 'CHF', 'KWD']) {
      for (const minor of [0, 5, -5, 1234, 1999, -123_456_789]) {
        const amount = fromMinor(minor, currency);
        expect(reread(amount, locale)).toEqual(amount);
      }
    }
    for (const amount of [fromMinor(2, 'USD', 6), fromMinor(-1_250_001, 'EUR', 6)]) {
      expect(reread(amount, locale)).toEqual(amount);
    }
  });

  test('the decimal mark is the one the price beside the box is written with', () => {
    expect(formatMoneyDecimal(fromMinor(1999, 'EUR'), 'de-DE')).toBe('19,99');
    expect(formatMoneyDecimal(fromMinor(1999, 'EUR'), 'en-DE')).toBe('19.99');
    expect(formatMoneyDecimal(fromMinor(1999, 'CHF'), 'fr-CH')).toBe('19.99');
    expect(formatMoneyDecimal(fromMinor(1999, 'JPY'), 'de-DE')).toBe('1999');
  });
});

describe('unit · parseAmount at a scale of the amount’s own', () => {
  const at = (text: string, scale: number, currency = 'USD') =>
    parseAmount(text, { currency, locale: 'en-US', scale });

  test('counts the places it is told, and says so on the value', () => {
    expect(at('0.000002', 6)).toEqual({ minor: 2, currency: 'USD', scale: 6 });
    expect(at('25', 6)).toEqual({ minor: 25_000_000, currency: 'USD', scale: 6 });
    // The currency's own scale names nothing new.
    expect(at('19.99', 2)).toEqual({ minor: 1999, currency: 'USD' });
  });

  test('one place too many is refused, naming the places there are', () => {
    expect(() => at('0.0000021', 6)).toThrow(/7 digits after the decimal mark, and it takes 6/);
    expect(() => at('5.5', 0)).toThrow(/1 digits after the decimal mark, and it takes 0/);
  });

  test('more than an amount can hold is asked for again, not a complaint about minor units', () => {
    for (const text of ['99999999999999999999', '90071992547409.92']) {
      expect(() => parseAmount(text, { currency: 'USD', locale: 'en-US' })).toThrow(
        /X_MONEY_INPUT_INVALID.*larger than an amount can be/,
      );
    }
    expect(at('90071992547409.91', 2).minor).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('a scale that is none is refused by its own code', () => {
    expect(() => at('1', 1.5)).toThrow(/X_MONEY_SCALE_INVALID/);
  });
});
