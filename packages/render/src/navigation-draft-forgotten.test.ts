// A field that asks for its text to be forgotten, in the one word of ours for it: `autocomplete` has another
// job on a field for a person's own name or address, and cannot say `off` there (WCAG 1.3.5).

import { expect, test } from 'bun:test';
import { control, fieldOf, form, pagesOf, show, tabStorage } from './navigation-draft-fixture';

/** A name typed into a form, sent and refused: what was kept, and what the form on the next page shows. */
const back = (field: Record<string, string>, around: Record<string, string> = {}) => {
  const holding = (value: string) => {
    const name = control('input', 'displayName', 'text', { value, autocomplete: 'name' });
    for (const [key, said] of Object.entries(field)) name.setAttribute(key, said);
    return form('7', '', around, [name]);
  };
  const storage = tabStorage();
  const typed = holding('typed');
  show(storage, [typed]).keep(typed);
  const kept = pagesOf(storage).length;
  const next = holding('');
  show(storage, [next]).restore();
  return { kept, shown: fieldOf(next, 'displayName').value };
};

test('a field that says nothing gets its text back', () => {
  expect(back({})).toEqual({ kept: 1, shown: 'typed' });
});

test('data-x-draft="off" is neither kept nor put back, on the field or on its form', () => {
  expect(back({ 'data-x-draft': 'off' })).toEqual({ kept: 0, shown: '' });
  expect(back({}, { 'data-x-draft': 'off' })).toEqual({ kept: 0, shown: '' });
});

test('the word of the field stands over that of its form', () => {
  expect(back({ 'data-x-draft': 'on' }, { 'data-x-draft': 'off' })).toEqual({
    kept: 1,
    shown: 'typed',
  });
});
