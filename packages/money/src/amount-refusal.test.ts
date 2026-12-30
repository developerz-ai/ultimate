// A refused amount says why as data: one stable reason per refusal `parseAmount` can raise, the
// values its sentence names, and a sentence for each in every catalog the framework ships.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { AMOUNT_REFUSALS, type AmountRefusalReason, amountRefusal } from './amount-refusal';
import { decimalNotNumeric } from './errors';
import { parseAmount } from './parse-input';

const thrownBy = (text: unknown, locale: string, currency: string, scale?: number): unknown => {
  try {
    parseAmount(text as string, { locale, currency, ...(scale === undefined ? {} : { scale }) });
  } catch (error) {
    return error;
  }
  return undefined;
};

const CASES: readonly (readonly [
  unknown,
  string,
  string,
  AmountRefusalReason,
  Readonly<Record<string, string | number>>,
])[] = [
  [12.5, 'en-US', 'USD', 'notText', {}],
  ['', 'en-US', 'USD', 'noDigits', {}],
  ['.', 'en-US', 'USD', 'noDigits', {}],
  ['12a', 'en-US', 'USD', 'unexpectedMark', { mark: 'a' }],
  // Not `"\u0007"` as a cause spells it: the sentence is a person's, so a mark that draws nothing
  // is named by its number.
  ['1\u00072', 'en-US', 'USD', 'unexpectedMark', { mark: 'U+0007' }],
  ['1\u034F2', 'en-US', 'USD', 'unexpectedMark', { mark: 'U+034F' }],
  ['1\uFE0F2', 'en-US', 'USD', 'unexpectedMark', { mark: 'U+FE0F' }],
  ['1.2.3', 'en-US', 'USD', 'repeatedDecimalMark', { mark: '.' }],
  ['1,234.56', 'de-DE', 'EUR', 'groupAfterDecimalMark', { mark: '.' }],
  ['1.5', 'de-DE', 'EUR', 'misplacedGroupMark', { mark: '.' }],
  ['(-5)', 'en-US', 'USD', 'secondSign', { mark: '-' }],
  ['1.005', 'en-US', 'USD', 'tooManyDecimals', { digits: 3, places: 2, currency: 'USD' }],
  ['99999999999999999', 'en-US', 'USD', 'tooLarge', {}],
];

describe('amountRefusal', () => {
  test.each([...CASES])('%p in %s as %s is %s', (text, locale, currency, reason, values) => {
    const error = thrownBy(text, locale, currency);
    expect(error).toBeUltimateError('X_MONEY_INPUT_INVALID');
    expect(amountRefusal(error)).toEqual({ reason, values });
  });

  test('every declared reason is one a text can earn', () => {
    expect([...new Set(CASES.map(([, , , reason]) => reason))].sort()).toEqual(
      (Object.keys(AMOUNT_REFUSALS) as AmountRefusalReason[]).sort(),
    );
  });

  test('a scale named by the amount is the places the reason carries', () => {
    expect(amountRefusal(thrownBy('0.0000001', 'en-US', 'USD', 6))).toEqual({
      reason: 'tooManyDecimals',
      values: { digits: 7, places: 6, currency: 'USD' },
    });
  });

  test('anything parseAmount did not raise has no reason', () => {
    const lookalike = new UltimateError({
      code: 'X_MONEY_INPUT_INVALID',
      cause: 'c',
      fix: 'f',
      meta: { reason: 'constructor', values: {} },
    });
    for (const other of [undefined, 'abc', decimalNotNumeric('x', 'USD'), lookalike]) {
      expect(amountRefusal(other)).toBeUndefined();
    }
  });
});

// Handed on, the sentence printed its own placeholders at the person: "{digits} decimals, …".
test('a reason without a value its sentence names is no refusal a form can say', () => {
  const carrying = (reason: string, values: unknown) =>
    amountRefusal(
      new UltimateError({
        code: 'X_MONEY_INPUT_INVALID',
        cause: 'c',
        fix: 'f',
        meta: { reason, values },
      }),
    );
  expect(carrying('tooManyDecimals', {})).toBeUndefined();
  expect(carrying('tooManyDecimals', { digits: 3, places: 2 })).toBeUndefined();
  expect(carrying('repeatedDecimalMark', { mark: null })).toBeUndefined();
  expect(carrying('tooLarge', {})).toEqual({ reason: 'tooLarge', values: {} });
});

describe('every reason has its sentence', () => {
  // Read as files: money and i18n share a tier, so neither may import the other.
  const placeholders = (sentence: string): string[] =>
    [...sentence.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? '').sort();

  test.each(['en', 'es', 'pt-BR', 'ro'])('%s', async (locale) => {
    const file = `${import.meta.dir}/../../i18n/src/catalogs/${locale}.json`;
    const catalog = (await Bun.file(file).json()) as {
      money: { refused: Record<string, string> };
    };
    const named = Object.fromEntries(
      Object.entries(catalog.money.refused).map(([reason, text]) => [reason, placeholders(text)]),
    );
    const wanted = Object.fromEntries(
      Object.entries(AMOUNT_REFUSALS).map(([reason, values]) => [reason, [...values].sort()]),
    );
    expect(named).toEqual(wanted);
  });
});
