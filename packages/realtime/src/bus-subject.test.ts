// The one subject builder for a shared bus: an app name as one token, and a scoped subject that
// no other app's wildcard, and no pre-namespace `x.change.>`, can match.

import { describe, expect, test } from 'bun:test';
import { busNamespace, scopedSubject, unscopedSubject } from './bus-subject';
import { subjectMatches } from './fanout';
import { CHANGE_SUBJECT_ALL } from './replicator-subject';

describe('busNamespace', () => {
  test('an app name that is already a subject token is kept as written', () => {
    expect(busNamespace('shop-front_2')).toBe('shop-front_2');
  });

  test('every character a subject token or a KV key cannot hold becomes `_`', () => {
    // `.` splits a token, `*` and `>` are wildcards, whitespace ends the subject.
    expect(busNamespace('a.b*c>d e/f')).toBe('a_b_c_d_e_f');
    expect(busNamespace('@scope/app')).toBe('_scope_app');
  });

  test('an empty name is a token still: never `x.app..x.change`', () => {
    expect(busNamespace('')).toBe('_');
  });
});

describe('scopedSubject', () => {
  test('puts the app between a reserved root and the subject the caller wrote', () => {
    expect(scopedSubject('shop', 'x.change.posts.org-1')).toBe('x.app.shop.x.change.posts.org-1');
  });

  test('two apps never share a subject, and a wildcard of one never matches the other', () => {
    const mine = scopedSubject('one', CHANGE_SUBJECT_ALL);
    expect(subjectMatches(mine, scopedSubject('one', 'x.change.posts.org-1'))).toBe(true);
    expect(subjectMatches(mine, scopedSubject('two', 'x.change.posts.org-1'))).toBe(false);
  });

  test('a scoped subject is never heard by a pre-namespace subscriber on `x.change.>`', () => {
    // An app NAMED `change` is the one that could collide, were the app the second token.
    expect(subjectMatches(CHANGE_SUBJECT_ALL, scopedSubject('change', 'x.change.posts.o'))).toBe(
      false,
    );
  });

  test('unscopedSubject hands the caller back the subject it wrote', () => {
    const subject = 'x.cache.invalidate';
    expect(unscopedSubject('shop', scopedSubject('shop', subject))).toBe(subject);
    // A subject without this app's prefix is handed back unchanged — a legacy delivery.
    expect(unscopedSubject('shop', subject)).toBe(subject);
  });
});
