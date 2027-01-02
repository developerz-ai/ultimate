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

test('a quoted value may hold any sign of a selector', () => {
  const value = 'a,b ~= :not([src])]';
  const doc = new FakeDocument([], [h('p', { title: value }, 'Said')]);
  expect(doc.querySelector(`[title="${value}"]`)?.textContent).toBe('Said');
  expect(doc.querySelector('[title=":not([src])"]')).toBeNull();
});

test('`:not([src])` is every element without one', () => {
  const doc = new FakeDocument([], [h('script', { src: '/a.js' }), h('script', { id: 'inline' })]);
  const inline = doc.querySelectorAll('script:not([src])').map((el) => el.getAttribute('id'));
  expect(inline).toEqual(['inline']);
});

test('any other is refused, never read as its first part, on an element with nothing in it too', () => {
  for (const selector of [
    'dialog h1',
    'dialog > h1',
    'h1.a',
    '#title',
    'h1:first-child',
    'h1,',
    ',h1',
    '',
    '[id="x]',
    '[id=x"]',
    '[id=x,y]',
    '[id=x y]',
    '[id=1x]',
    '[id=]',
  ]) {
    expect(() => page().querySelector(selector)).toThrow('the fake DOM cannot read');
    expect(() => h('div', {}).querySelectorAll(selector)).toThrow('the fake DOM cannot read');
  }
});
