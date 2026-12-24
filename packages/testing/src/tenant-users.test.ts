// What the tenant proof hunts of A's own user, by leg and by kind of call, and what an entry's
// input has to hold before B counts as the bearer of something made for A.

import { describe, expect, test } from 'bun:test';
import {
  answersUser,
  type FrameworkRows,
  huntedUser,
  mintedFor,
  unhanded,
  unjudgedTables,
  userIn,
  userMarks,
} from './tenant-users';
import { testName } from './test-types';

const ID = '3f2504e0-4f89-51d3-9a0c-0305e82c3301';
const EMAIL = 'user-5d1c0e@exercise.invalid';
const user = { id: ID, email: EMAIL, stored: async () => 'd0' };
const declared = new Set(['posts', 'x_ledger']);
const rows = (init: Partial<FrameworkRows> = {}): FrameworkRows => ({
  declared,
  columns: new Set(),
  people: new Map(),
  user,
  ...init,
});

describe(testName('unit', 'the marks of A’s own user'), () => {
  test('the id is hunted until A’s own write could have put it anywhere', () => {
    expect(userMarks(user, 'before', false)).toContain(ID);
    expect(userMarks(user, 'after', false)).toEqual([user.email]);
    // A query writes nothing: the id can only have been read.
    expect(userMarks(user, 'after', true)).toContain(ID);
    expect(userMarks(undefined, 'before', true)).toEqual([]);
  });

  test('A’s id in A’s own answer is evidence only behind a read of x_users', () => {
    expect(answersUser(user, { viewer: ID }, ['posts'])).toBe(false);
    expect(answersUser(user, { viewer: ID }, ['x_users'])).toBe(true);
    expect(answersUser(user, { mail: user.email }, [])).toBe(true);
    expect(answersUser(undefined, { mail: user.email }, ['x_users'])).toBe(false);
  });

  test('what B was handed is no find: its echo and the row look the same', () => {
    const row = { id: ID, email: EMAIL };
    expect(answersUser(user, row, ['x_users'], { q: user.email })).toBe(true);
    expect(answersUser(user, { q: user.email }, ['x_users'], { q: user.email })).toBe(false);
    expect(answersUser(user, { id: ID }, ['x_users'], { q: ID })).toBe(false);
    expect(answersUser(user, row, ['x_users'], { q: ID })).toBe(true);
  });

  test('an address is handed however it is spelt, and an id only as itself', () => {
    const marks = [EMAIL, ID];
    for (const q of [` ${EMAIL} `, `Ann <${EMAIL.toUpperCase()}>`, encodeURIComponent(EMAIL)]) {
      expect(unhanded(marks, { q })).toEqual([ID]);
    }
    const [local, host] = EMAIL.split('@');
    expect(unhanded(marks, { to: { local, host } })).toEqual([ID]);
    expect(unhanded(marks, { q: 'someone@exercise.invalid' })).toEqual(marks);
    expect(unhanded(marks, { path: `/users/${ID}` })).toEqual([EMAIL]);
    expect(unhanded(marks, {})).toEqual(marks);
    // The address the pass seats A under spells the id: the id alone does not hand it over, and it
    // hands over the id.
    const seated = `${ID}@exercise.invalid`;
    expect(unhanded([seated, ID], { q: ID })).toEqual([seated]);
    expect(unhanded([seated, ID], { q: encodeURIComponent(seated) })).toEqual([]);
  });
});

describe(testName('unit', 'what an entry minted'), () => {
  const drawn = { q: 'sample', orgId: '00000000-0000-4000-8000-000000000000' };

  test('a token no draw and no seeded row holds is one, at any depth', () => {
    expect(mintedFor({ token: 'c2lnbmVkLWJ5LXRoZS1zZXJ2ZXI' }, drawn, [])).toBe(true);
    expect(mintedFor({ answer: [{ sig: 'c2lnbmVkLWJ5LXRoZS1zZXJ2ZXI' }] }, drawn, [])).toBe(true);
  });

  test('a seeded id, the drawn value, a word, an address, an instant and a key are none', () => {
    expect(mintedFor({ userId: ID.toUpperCase() }, drawn, [ID])).toBe(false);
    expect(mintedFor({ ...drawn }, drawn, [])).toBe(false);
    const plain = { q: 'every member of the team', to: 'someone@corp.example.test' };
    expect(mintedFor({ ...plain, at: '2026-01-01T00:00:00.000Z' }, drawn, [])).toBe(false);
    expect(mintedFor({ includeDisabledMembers: true }, drawn, [])).toBe(false);
  });
});

describe(testName('unit', 'the tables a proof could not judge'), () => {
  test('x_users with A’s row to find is judged; any other table no entity seeds is named', () => {
    expect(unjudgedTables(rows(), ['x_users', 'x_ledger'])).toEqual([]);
    expect(unjudgedTables(rows(), ['x_sessions', 'x_passkeys', 'x_sessions'])).toEqual([
      "x_passkeys, x_sessions: the pass plants no row of A's there",
    ]);
    expect(unjudgedTables(undefined, ['x_sessions'])).toEqual([]);
  });

  test('x_users with none of A’s says why, unless it is declared everybody’s', () => {
    const none = { user: { none: 'the call acts as nobody' } };
    expect(unjudgedTables(rows(none), ['x_users'])).toEqual(['x_users: the call acts as nobody']);
    expect(unjudgedTables(rows({ ...none, globalUsers: 'staff' }), ['x_users'])).toEqual([]);
    // Everybody's to read is nobody else's to change: the write half still watches the row.
    expect(huntedUser(rows({ globalUsers: 'staff' }))).toBeUndefined();
    expect(userIn(rows({ globalUsers: 'staff' }))).toBe(user);
  });
});
