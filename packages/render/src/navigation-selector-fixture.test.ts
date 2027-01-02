// A selector the fake DOM cannot read is refused: answered with another element, a test would pass or
// fail for a reason nobody sees.

import { expect, test } from 'bun:test';
import { FakeDocument, h } from './navigation-dom-fixture';

const page = () =>
  new FakeDocument(
    [],
    [h('dialog', {}, [h('h1', { class: 'a b' }, 'Title'), h('div', { role: 'status' }, 'Said')])],
  );

test('a tag, an attribute, a list of both and `*` are read', () => {
  const doc = page();
  for (const selector of ['h1', '[class~="a"]', 'h1[class="a b"]', 'h2, h1'])
    expect(doc.querySelector(selector)?.textContent).toBe('Title');
  expect(doc.querySelector('dialog')?.querySelectorAll('*')).toHaveLength(2);
});

test('a descendant, a child, a class, an id or a pseudo-class is refused, never read as its first part', () => {
  for (const selector of ['dialog h1', 'dialog > h1', 'h1.a', '#title', 'h1:first-child'])
    expect(() => page().querySelector(selector)).toThrow('the fake DOM cannot read');
});
