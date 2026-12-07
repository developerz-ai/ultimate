// A slug is a URL forever, and `createPost` derives one from any title or normalises a caller's:
// a slug with spaces, or a title with no ASCII letter, must still land a valid slug — it answered
// an undeclared 422 (`X_INVARIANT_VIOLATED`) until the contract's generated input found it.

import { expect, test } from 'bun:test';
import { isValidSlug, SLUG_MAX, slugify } from './posts';

test.each([
  ['Hello, World!', 'hello-world'],
  ['  My Post  ', 'my-post'],
  ['Crème brûlée', 'creme-brulee'],
  ['日本語', 'u65e5-u672c-u8a9e'],
  ['café 東京', 'cafe-u6771-u4eac'],
  ['!!!', 'post'],
  ['', 'post'],
])('%p slugs to %p, a valid slug', (title, slug) => {
  expect(slugify(title)).toBe(slug);
  expect(isValidSlug(slugify(title))).toBe(true);
});

test('two titles in another script keep two slugs', () => {
  expect(slugify('東京')).not.toBe(slugify('京都'));
});

test('a long title is cut to the bound, never ending on a hyphen', () => {
  const slug = slugify('ab '.repeat(80));
  expect(isValidSlug(slug)).toBe(true);
});

test('a long hostile title is trimmed without superlinear backtracking', () => {
  // The old `/^-+|-+$/g` trim retried a hyphen run from every position: ~465 ms at n=20k.
  // Two long hyphen runs around a letter make the anchor retry both ends.
  const hostile = `a${'-'.repeat(20_000)}a${'-'.repeat(20_000)}`;
  const started = performance.now();
  const slug = slugify(hostile);
  expect(performance.now() - started).toBeLessThan(500);
  expect(isValidSlug(slug)).toBe(true);
});

test('the trailing separator trim runs only after the slug is bounded', () => {
  const source = slugify.toString();
  expect(source).not.toContain('/^-+|-+$/g');
  expect(source).toMatch(/\.slice\(0,\s*SLUG_MAX\)\s*\.replace\(\/-\+\$\/\s*,/);
  expect(slugify(`${'a'.repeat(SLUG_MAX - 1)} b`)).toBe('a'.repeat(SLUG_MAX - 1));
});
