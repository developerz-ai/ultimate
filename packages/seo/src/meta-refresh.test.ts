// `meta.refresh` (#1627): a page that polls a short server-side process by reloading itself, with
// no script, says so in its head — and only ever toward a path on its own origin.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { type RouteMeta, renderMeta } from './meta';

const refreshOf = (meta: RouteMeta) =>
  renderMeta(meta).filter((tag) => tag.attrs['http-equiv'] === 'refresh');

const codeOf = (meta: RouteMeta): string => {
  try {
    renderMeta(meta);
  } catch (error) {
    return isUltimateError(error) ? error.code : 'not coded';
  }
  return expect.unreachable('the refresh was rendered');
};

describe('meta.refresh', () => {
  test('a delay alone reloads the page; with a url it goes there', () => {
    expect(refreshOf({ refresh: { seconds: 2 } })).toEqual([
      { tag: 'meta', attrs: { 'http-equiv': 'refresh', content: '2' } },
    ]);
    expect(refreshOf({ refresh: { seconds: 0, url: '/checkout/return?id=7' } })).toEqual([
      { tag: 'meta', attrs: { 'http-equiv': 'refresh', content: '0;url=/checkout/return?id=7' } },
    ]);
    expect(refreshOf({ title: 't' })).toEqual([]);
  });

  test.each([
    ['another origin', { seconds: 1, url: 'https://evil.example/' }],
    ['a protocol-relative url', { seconds: 1, url: '//evil.example/' }],
    ['a backslash host', { seconds: 1, url: '/\\evil.example/' }],
    ['a script url', { seconds: 1, url: 'javascript:alert(1)' }],
    ['whitespace in the url', { seconds: 1, url: '/a b' }],
    ['a fractional delay', { seconds: 1.5 }],
    ['a negative delay', { seconds: -1 }],
    ['a delay past a day', { seconds: 86_401 }],
  ])('%s is X_SEO_REFRESH_INVALID', (_, refresh) => {
    expect(codeOf({ refresh })).toBe('X_SEO_REFRESH_INVALID');
  });
});
