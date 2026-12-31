// The two notations an amount is posted in, told apart by the part beside it: a locale is decimal
// text, a number or nothing is minor units. Mixing them up is a price ten or a hundred times off.

import { describe, expect, test } from 'bun:test';
import { amountOf, amountProblem, amountText, redrawnAmount } from './money-text';

const USD = { minor: 1999, currency: 'USD' } as const;

describe('unit · what an amount is drawn as, it is read as', () => {
  test.each([
    [USD, 'en', { text: '19.99', currency: 'USD', scale: 'en' }],
    [USD, 'de-DE', { text: '19,99', currency: 'USD', scale: 'de-DE' }],
    [{ minor: 25, currency: 'JPY' }, 'de-DE', { text: '25', currency: 'JPY', scale: 'de-DE' }],
    [{ minor: 25, currency: 'KWD' }, 'en', { text: '0.025', currency: 'KWD', scale: 'en' }],
    [
      { minor: 2, currency: 'USD', scale: 6 },
      'en',
      { text: '0.000002', currency: 'USD', scale: 'en:6' },
    ],
    [
      { minor: 2, currency: 'JPY', scale: 2 },
      'en',
      { text: '0.02', currency: 'JPY', scale: 'en:2' },
    ],
    [USD, undefined, { text: '1999', currency: 'USD' }],
    [
      { minor: 2, currency: 'USD', scale: 6 },
      undefined,
      { text: '2', currency: 'USD', scale: '6' },
    ],
  ])('%j in %s', (value, locale, drawn) => {
    expect(amountText(value, value.currency, locale)).toEqual(drawn);
    expect(amountOf(drawn)).toEqual(value);
  });

  test('the same digits are two amounts, and the part beside them says which', () => {
    expect(amountOf({ text: '25', currency: 'USD', scale: 'en' })).toEqual({
      minor: 2500,
      currency: 'USD',
    });
    expect(amountOf({ text: '25', currency: 'USD' })).toEqual({ minor: 25, currency: 'USD' });
  });

  test('a currency nobody registered has no known places: minor units, both ways', () => {
    const odd = { minor: 1999, currency: 'QQQ' };
    const drawn = amountText(odd, 'QQQ', 'en');
    expect(drawn).toEqual({ text: '1999', currency: 'QQQ' });
    expect(amountOf(drawn)).toEqual(odd);
    expect(redrawnAmount(drawn, 'en')).toEqual(drawn);
  });
});

describe('unit · text that is no amount', () => {
  test('goes on as the text, never as an object an entity could read a number out of', () => {
    for (const given of [
      { text: '19,99', currency: 'USD', scale: 'en' },
      { text: '7', currency: '', scale: 'en' },
      { text: '7', currency: 'usd', scale: 'en' },
      { text: '7', currency: 'USD', scale: 'en:99' },
    ]) {
      expect(amountOf(given)).toBe(given.text);
      expect(amountProblem(given, 'en')?.message).toBeString();
    }
    const problem = amountProblem({ text: '19,99', currency: 'USD', scale: 'en' }, 'en');
    expect(problem?.message).toContain('could not be read as USD in en');
    expect([problem?.messageKey, problem?.messageValues]).toEqual([
      'money.refused.misplacedGroupMark',
      { mark: ',' },
    ]);
    // Refused for its currency, not its digits: no reason of the amount's own to say.
    const nowhere = amountProblem({ text: '7', currency: 'usd', scale: 'en' }, 'en');
    expect(nowhere?.messageKey).toBeUndefined();
    expect(amountProblem({ text: '19.99', currency: 'USD', scale: 'en' }, 'en')).toBeUndefined();
  });
});

describe('unit · minor units are whole digits', () => {
  test.each(['2,500', '25.00', '1e3', '0x10', '25 00', '+25', '.5', '99999999999999999999'])(
    '%s is none, and the refusal says how the box is written',
    (text) => {
      const given = { text, currency: 'EUR' };
      expect(amountOf(given)).toBe(text);
      expect(amountProblem(given, 'en')?.message).toContain('for example 19.99');
      expect(amountProblem(given, 'de-DE')).toMatchObject({
        messageKey: 'admin.error.amount-minor-units',
        messageValues: { sample: '19,99' },
      });
      expect(amountProblem(given, 'de-DE')?.message).toContain('for example 19,99');
      expect(amountProblem({ ...given, currency: 'JPY' }, 'en')?.message).toContain(
        'for example 1999',
      );
      // A currency nobody registered is drawn, and so typed, in minor units.
      expect(amountProblem({ ...given, currency: 'QQQ' }, 'en')?.message).toContain(
        'for example 1999',
      );
    },
  );

  test('a negative amount and a space around one are whole', () => {
    expect(amountOf({ text: ' -500 ', currency: 'USD' })).toEqual({ minor: -500, currency: 'USD' });
    expect(amountProblem({ text: '-500', currency: 'USD' }, 'en')).toBeUndefined();
  });
});

describe('unit · drawn again after a refusal', () => {
  test('decimal text is itself, in the locale it was typed in', () => {
    const typed = { text: '1.234', currency: 'EUR', scale: 'de-DE' };
    expect(redrawnAmount(typed, 'en')).toEqual(typed);
  });

  test('minor units become the money they mean, since the box is read as decimals', () => {
    expect(redrawnAmount({ text: '25', currency: 'USD' }, 'en')).toEqual({
      text: '0.25',
      currency: 'USD',
      scale: 'en',
    });
    // What was no number of minor units is not drawn at all: this box would read it as dollars.
    for (const text of ['abc', '2,500', '25.00', '1e3']) {
      expect(redrawnAmount({ text, currency: 'USD' }, 'en')).toBeUndefined();
    }
    expect(redrawnAmount({ text: '7', currency: 'USD', scale: '99' }, 'en')).toBeUndefined();
    // Nothing typed is still nothing, and a box that counts minor units itself keeps the text.
    expect(redrawnAmount({ text: ' ', currency: 'USD' }, 'en')?.text).toBe('');
    expect(redrawnAmount({ text: '2,5', currency: 'QQQ' }, 'en')?.text).toBe('2,5');
  });
});
