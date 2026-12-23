// One control's text, three ways: what it is drawn with, what a post carried for it, and what that
// text means to the column. "Untouched" is the first two being equal.

import { describe, expect, test } from 'bun:test';
import { drawnText, givenText, isThreeState, meaningOf, sameText } from './control-text';
import type { AdminField } from './fields';

const field = (over: Partial<AdminField>): AdminField => ({
  entity: 'invoice',
  name: 'x',
  type: 'text',
  widget: 'text-input',
  labelKey: 'admin.invoice.field.x',
  required: false,
  readOnly: false,
  sensitive: false,
  inList: true,
  filterable: false,
  sortable: false,
  searchable: false,
  ...over,
});

const instant = field({ type: 'timestamptz', widget: 'datetime' });

describe('unit · drawnText', () => {
  test('a year the box has no spelling for is drawn empty, so an empty post is no change', () => {
    // A browser drops a value its control cannot hold and posts '' for it: drawn as it was, the
    // stored instant was cleared by a save that touched another column.
    const drawn = drawnText(instant, new Date('+012026-01-02T03:04:05.006Z'));
    expect(drawn).toEqual({ text: '' });
    expect(sameText(drawn, givenText(instant, { x: '' }) ?? { text: 'absent' })).toBe(true);
  });

  test('line breaks compare as one, whatever the value and the post spell them', () => {
    const prose = field({ type: 'textarea', widget: 'textarea' });
    for (const stored of ['a\nb', 'a\r\nb', 'a\rb']) {
      const given = givenText(prose, { x: 'a\r\nb' });
      expect(given).toEqual({ text: 'a\nb' });
      expect(sameText(drawnText(prose, stored), given ?? { text: '' })).toBe(true);
    }
  });

  test('a money control is both halves, and an empty amount has no currency to differ by', () => {
    const total = field({ type: 'money', widget: 'money' });
    const drawn = drawnText(total, { minor: 1999n, currency: 'EUR' });
    expect(drawn).toEqual({ text: '1999', currency: 'EUR' });
    const usd = givenText(total, { x: '1999', 'x.currency': 'USD' });
    expect(sameText(drawn, usd ?? { text: '' })).toBe(false);
    expect(sameText({ text: '', currency: 'EUR' }, { text: '' })).toBe(true);
  });
});

describe('unit · a boolean', () => {
  const box = field({ type: 'boolean', widget: 'checkbox', required: true });
  const three = { ...box, required: false, nullable: true };

  test('that takes no NULL is a box: absent is false, and a null it holds is untouched by it', () => {
    expect(isThreeState(box)).toBe(false);
    expect(givenText(box, {})).toEqual({ text: 'false' });
    expect(givenText(box, { x: 'on' })).toEqual({ text: 'true' });
    expect(drawnText(box, null)).toEqual({ text: 'false' });
  });

  test('that takes NULL is a choice of three: absent is no answer at all', () => {
    expect(isThreeState(three)).toBe(true);
    expect(givenText(three, {})).toBeUndefined();
    expect([null, true, false].map((value) => drawnText(three, value).text)).toEqual([
      '',
      'true',
      'false',
    ]);
    expect(['', 'true', 'false'].map((text) => meaningOf(three, { text }))).toEqual([
      null,
      true,
      false,
    ]);
  });
});

describe('unit · meaningOf reads text as the COLUMN holds it', () => {
  const plan = field({ type: 'relation', widget: 'reference', relation: { entity: 'plans' } });

  test('an integer foreign key is a number, a uuid or a bigint one is its text', () => {
    expect(meaningOf({ ...plan, columnKind: 'integer' }, { text: '7' })).toBe(7);
    expect(meaningOf({ ...plan, columnKind: 'bigint' }, { text: '7' })).toBe('7');
    expect(meaningOf(plan, { text: '7' })).toBe('7');
    // Handed on as typed: the schema names the field, in its own words.
    expect(meaningOf({ ...plan, columnKind: 'integer' }, { text: 'seven' })).toBe('seven');
  });
});
