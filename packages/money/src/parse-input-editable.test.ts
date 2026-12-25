// The two halves of an editable amount: what `formatMoneyDecimal` puts in the box, `parseAmount`
// reads back to the same amount, for zero, two and three places, in the locale's own notation.

import { describe, expect, test } from 'bun:test';
import { formatMoneyDecimal } from './format';
import { fromMinor, type Money } from './money';
import { parseAmount } from './parse-input';

/** The runtime formats numbers for `tag` by its own name, not by a shorter one it falls back to. */
const isOwn = (tag: string): boolean => new Intl.NumberFormat(tag).resolvedOptions().locale === tag;

/** Every language this runtime formats numbers for, in its default script and region. */
const everyLanguage = (): readonly string[] => {
  const letters = [...'abcdefghijklmnopqrstuvwxyz'];
  const pairs = letters.flatMap((a) => letters.map((b) => `${a}${b}`));
  return [...pairs, ...pairs.flatMap((pair) => letters.map((c) => `${pair}${c}`))].filter(
    (tag) => Intl.NumberFormat.supportedLocalesOf(tag).length > 0 && isOwn(tag),
  );
};

/**
 * Beside the bare languages: tags with a script, tags with a numeric region, and countries that write
 * an amount another way than their language does. ICU 78 has 949 tags and 47 ways to write one (marks,
 * digits, grouping, signs): these and the languages hold each, and all 949 only take longer.
 */
const BESIDES = [
  ...['ff-Adlm-SN', 'kk-Arab-CN', 'pa-Arab-PK', 'sd-Deva-IN', 'sr-Latn-RS', 'uz-Arab-AF'],
  ...['zh-Hant-TW', 'ar-001', 'en-150', 'es-419'],
  ...['ar-EG', 'ar-MA', 'bn-IN', 'de-AT', 'de-CH', 'en-DE', 'en-FR', 'en-IN', 'fr-CH', 'pt-PT'],
];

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

  // was: "in every locale Intl knows"
  test('in every language Intl knows, and in the scripts and regions that write it otherwise', () => {
    const languages = everyLanguage();
    // 245 on ICU 78: a list that came out empty would hold nothing, and so would a tag that fell back.
    expect(languages.length).toBeGreaterThan(200);
    expect(BESIDES.filter((tag) => !isOwn(tag))).toEqual([]);
    const lost = [...languages, ...BESIDES].flatMap((locale) =>
      ['JPY', 'CHF', 'KWD'].flatMap((currency) => {
        const amount = fromMinor(-123_456_789, currency);
        return Bun.deepEquals(reread(amount, locale), amount) ? [] : [`${locale} ${currency}`];
      }),
    );
    expect(lost).toEqual([]);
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
