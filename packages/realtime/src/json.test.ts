// The value domain. This package owns NO hash: `canonicalJson` and the sharing-key `fingerprint`
// are `@ultimat3/core`'s, and the 32-bit `fnv1a` that stayed behind for `LiveCursor.digest` was
// deleted with it (2026-08-24). The pin that used to live here — "fnv1a is never the sharing key,
// because 32 bits is a collision anyone finds offline in seconds" — is now enforced by the module
// not exporting one, which is the stronger form of the same rule.

import { describe, expect, test } from 'bun:test';
import { changedColumns, isRow, type LiveRow, sameJson } from './json';
import { narrowRow } from './matcher-bridge';

describe('changedColumns is what an update patch carries', () => {
  test('answers only what moved, so a patch is not a whole row', () => {
    expect(
      changedColumns({ id: 'p1', likes: 0, title: 't' }, { id: 'p1', likes: 1, title: 't' }),
    ).toEqual({
      likes: 1,
    });
  });

  test('an insert has no before, so every column is a change', () => {
    expect(changedColumns(null, { id: 'p1', likes: 0 })).toEqual({ id: 'p1', likes: 0 });
  });

  test('compares nested values structurally, not by reference', () => {
    expect(changedColumns({ id: 'p1', tags: ['a'] }, { id: 'p1', tags: ['a'] })).toEqual({});
    expect(changedColumns({ id: 'p1', tags: ['a'] }, { id: 'p1', tags: ['b'] })).toEqual({
      tags: ['b'],
    });
  });
});

test('a column is itself whatever its name, one that every object has too', () => {
  const row = (json: string): LiveRow => JSON.parse(json) as LiveRow;
  const [none, was, is] = [
    row('{"id":"a"}'),
    row('{"id":"a","__proto__":{}}'),
    row('{"id":"a","__proto__":{"k":1},"toString":"x"}'),
  ];
  expect(JSON.stringify(changedColumns(none, was))).toBe('{"__proto__":{}}');
  expect(JSON.stringify(changedColumns(was, is))).toBe('{"__proto__":{"k":1},"toString":"x"}');
  expect(JSON.stringify(narrowRow(is, new Set(['__proto__'])))).toBe(
    '{"id":"a","__proto__":{"k":1}}',
  );
});

describe('sameJson is structural equality over the value domain', () => {
  test('equal values are equal whatever their identity or key order', () => {
    expect(sameJson([1, { a: [true, null] }], [1, { a: [true, null] }])).toBe(true);
    expect(sameJson({ a: 1, b: { c: 'x' } }, { b: { c: 'x' }, a: 1 })).toBe(true);
    expect(sameJson(new Date(5), new Date(5))).toBe(true);
    expect(sameJson(Number.NaN, Number.NaN)).toBe(true);
  });

  test('any difference in shape, length, key or leaf is a difference', () => {
    expect(sameJson([1, 2], [1, 2, 3])).toBe(false);
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameJson({ a: 1 }, { b: 1 })).toBe(false);
    expect(sameJson([], {})).toBe(false);
    expect(sameJson({ a: null }, { a: {} })).toBe(false);
    expect(sameJson('1', 1)).toBe(false);
    expect(sameJson(new Date(5), new Date(6))).toBe(false);
    expect(sameJson(new Date(5), {})).toBe(false);
  });

  test('a changed column is reported whatever key order the server serialised', () => {
    expect(
      changedColumns({ id: 'p1', meta: { a: 1, b: 2 } }, { id: 'p1', meta: { b: 2, a: 1 } }),
    ).toEqual({});
  });
});

describe('isRow', () => {
  test('requires a string id, because every window and every map is keyed by one', () => {
    expect(isRow({ id: 'p1' })).toBe(true);
    expect(isRow({ id: 1 })).toBe(false);
    expect(isRow({})).toBe(false);
    expect(isRow(null)).toBe(false);
    expect(isRow(['id'])).toBe(false);
  });
});
