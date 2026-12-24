// The suggester three packages read: `@ultimat3/cli` for an unknown command, flag, type or
// declaration, `@ultimat3/policy` for an unknown permission. What is pinned here is what a caller's
// `fix:` line depends on — the cutoff, the tie-break, and that a far-away word suggests NOTHING.

import { describe, expect, test } from 'bun:test';
import { nearestName } from './nearest-name';

describe('unit · nearestName', () => {
  test('a caller may ask for a closer match, and never for a looser one', () => {
    expect(nearestName('runs', ['banks'])).toBe('banks');
    expect(nearestName('runs', ['banks'], 1)).toBeUndefined();
    expect(nearestName('run', ['runs'], 1)).toBe('runs');
    expect(nearestName('zzzz', ['migrate'], 99)).toBeUndefined();
  });

  test('one transposition, one insertion and one deletion all resolve', () => {
    expect(nearestName('migarte', ['migrate', 'gen', 'reset'])).toBe('migrate');
    expect(nearestName('migratee', ['migrate', 'gen'])).toBe('migrate');
    expect(nearestName('migrat', ['migrate', 'gen'])).toBe('migrate');
    expect(nearestName('billing:wirte', ['billing:write', 'billing:read'])).toBe('billing:write');
  });

  test('an exact name answers itself, at distance zero', () => {
    expect(nearestName('migrate', ['gen', 'migrate', 'reset'])).toBe('migrate');
  });

  // The cutoff is the whole guarantee. Leading with a "suggestion" four edits away sends a reader
  // to a command that was never what they meant, and a wrong lead is worse than none — which is
  // why every caller has a second arm for `undefined` rather than a fallback name.
  test('nothing within three edits is undefined, never a distant word', () => {
    expect(nearestName('zzzz', ['migrate', 'gen'])).toBeUndefined();
    expect(nearestName('billing:write', ['orders:cancel'])).toBeUndefined();
    // Exactly at the cutoff and exactly past it: three edits answers, four does not.
    expect(nearestName('migr', ['migrate'])).toBe('migrate');
    expect(nearestName('mig', ['migrate'])).toBeUndefined();
  });

  test('an empty candidate list is undefined, not a throw', () => {
    expect(nearestName('migrate', [])).toBeUndefined();
  });

  // Ties keep the FIRST candidate, which is the order the caller declared them in — a
  // `definePermissions([...])` list and a `CommandSpec` list are both authored orders. Without the
  // strict `<` the answer would be the LAST equally-close name and no test could pin either.
  test('a tie keeps the first declared candidate', () => {
    expect(nearestName('cat', ['bat', 'hat', 'mat'])).toBe('bat');
    expect(nearestName('cat', ['mat', 'hat', 'bat'])).toBe('mat');
  });
});

describe('unit · the cutoff scales with length', () => {
  // Three edits is a typo in `migrate` and a different word in `db`: at a fixed cutoff every one-
  // and two-letter input was "near" every short command, since replacing all of it costs ≤ 3.
  test('a suggestion that shares nothing with the input is not a suggestion', () => {
    expect(nearestName('a', ['db', 'gen'])).toBeUndefined();
    expect(nearestName('zz', ['db'])).toBeUndefined();
    expect(nearestName('zzz', ['gen'])).toBeUndefined();
    expect(nearestName('', ['db', 'gen'])).toBeUndefined();
  });

  // `x g mail reminder` answered `x g task reminder`, and that wrote a cron task nobody asked for.
  test('four letters with three of them changed is another word', () => {
    expect(nearestName('mail', ['task', 'route'])).toBeUndefined();
    expect(nearestName('mial', ['task', 'mail'])).toBe('mail');
    expect(nearestName('dve', ['new', 'dev'])).toBe('dev');
  });

  test('a short name one edit away still resolves', () => {
    expect(nearestName('d', ['db', 'gen'])).toBe('db');
    expect(nearestName('dbb', ['db', 'gen'])).toBe('db');
    expect(nearestName('gem', ['db', 'gen'])).toBe('gen');
  });
});

describe('unit · a hostile input costs nothing', () => {
  // The input can be a caller's: `@ultimat3/action` and `@ultimat3/query` ask for the nearest
  // declared key to an unknown input key, before any dedupe. A grid per candidate made a 1M-char
  // key ~300 MB and most of a second of sync CPU per request. A length gap past the cutoff can
  // never be within it, so such a pair is skipped before anything is allocated.
  test('a million-character input against short candidates answers undefined, at once', () => {
    const huge = 'a'.repeat(1_000_000);
    const started = performance.now();
    expect(nearestName(huge, ['limit', 'offset', 'status'])).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(50);
  });

  test('the length gate keeps every answer the cutoff gave', () => {
    expect(nearestName('migr', ['migrate'])).toBe('migrate');
    expect(nearestName('migratexyz', ['migrate'])).toBe('migrate');
    expect(nearestName('migratexyzw', ['migrate'])).toBeUndefined();
  });
});
