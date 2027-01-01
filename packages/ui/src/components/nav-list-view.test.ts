import { describe, expect, test } from 'bun:test';
import { currentIn, currentOf } from './nav-list-view';

const items = [{ href: '/' }, { href: '/runs' }, { href: '/runs/new' }, { href: '/settings' }];

describe('currentOf', () => {
  test('/runs/7 marks /runs, not /', () => {
    expect(currentOf(items, '/runs/7')).toBe(1);
  });

  test('the longest covering href wins, query and fragment ignored', () => {
    expect(currentOf(items, '/runs/new?draft=1#top')).toBe(2);
    expect(currentOf(items, '/settings/')).toBe(3);
  });

  test('a prefix that is not a whole segment does not cover', () => {
    expect(currentOf([{ href: '/run' }, { href: '/' }], '/runs')).toBe(1);
    expect(currentOf([{ href: '/run' }], '/runs')).toBe(-1);
  });

  test('two equal hrefs: the first wins, never both', () => {
    expect(currentOf([{ href: '/a' }, { href: '/a' }], '/a/b')).toBe(0);
  });
});

describe('currentIn', () => {
  test('follows the page, and works it out once for all the links that ask', () => {
    let page = '/runs/7';
    let read = 0;
    const counted = items.map(({ href }) => ({
      get href() {
        read += 1;
        return href;
      },
    }));
    const current = currentIn(counted, () => page);
    expect(items.map(() => current())).toEqual([1, 1, 1, 1]);
    const once = read;
    expect(once).toBeGreaterThan(0);
    page = '/settings';
    expect(items.map(() => current())).toEqual([3, 3, 3, 3]);
    expect(read).toBe(2 * once);
    page = '/';
    expect(current()).toBe(0);
  });
});
