// A field that asks for its text to be forgotten, in the one word of ours for it: `autocomplete` has another
// job on a field for a person's own name or address, and cannot say `off` there (WCAG 1.3.5).

import { expect, test } from 'bun:test';
import { control, fieldOf, form, pagesOf, show, tabStorage } from './navigation-draft-fixture';

type Attributes = Readonly<Record<string, string>>;

/**
 * A name typed into a form, sent and refused: what was kept, and what the form on the next page shows,
 * the same one or one with the attributes of `next`.
 */
const back = (field: Attributes, around: Attributes = {}, next: readonly Attributes[] = []) => {
  const holding = (value: string, [own, outer]: readonly Attributes[]) => {
    const name = control('input', 'displayName', 'text', { value, autocomplete: 'name' });
    for (const [key, said] of Object.entries(own ?? {})) name.setAttribute(key, said);
    return form('7', '', outer ?? {}, [name]);
  };
  const storage = tabStorage();
  const typed = holding('typed', [field, around]);
  show(storage, [typed]).keep(typed);
  const kept = pagesOf(storage).length;
  const again = holding('', next.length === 0 ? [field, around] : next);
  show(storage, [again]).restore();
  return { kept, shown: fieldOf(again, 'displayName').value };
};

test('a field that says nothing gets its text back', () => {
  expect(back({})).toEqual({ kept: 1, shown: 'typed' });
});

test('data-x-draft="off" is neither kept nor put back, on the field or on its form', () => {
  expect(back({ 'data-x-draft': 'off' })).toEqual({ kept: 0, shown: '' });
  expect(back({}, { 'data-x-draft': 'off' })).toEqual({ kept: 0, shown: '' });
});

test('nor is a text put back that was kept before the page said so', () => {
  // A deploy between the two: the form that comes back asks for what the one typed into did not.
  const off = { 'data-x-draft': 'off' };
  expect(back({}, {}, [off])).toEqual({ kept: 1, shown: '' });
  expect(back({}, {}, [{}, off])).toEqual({ kept: 1, shown: '' });
});

test('the word of the field stands over that of its form', () => {
  expect(back({ 'data-x-draft': 'on' }, { 'data-x-draft': 'off' })).toEqual({
    kept: 1,
    shown: 'typed',
  });
});
