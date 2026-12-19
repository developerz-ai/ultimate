// The one subject builder for a shared bus: an app name as one token, and a scoped subject that
// no other app's wildcard, and no pre-namespace `x.change.>`, can match.

import { describe, expect, test } from 'bun:test';
import {
  busNamespace,
  isMarkedPayload,
  markedPayload,
  scopedSubject,
  unscopedSubject,
} from './bus-subject';
import { subjectMatches } from './fanout';
import { encodeResync, parseResync } from './replication-resync';
import { encodeHandover, parseHandover } from './replicator-handover';
import { CHANGE_SUBJECT_ALL } from './replicator-subject';
import { decode, PROTOCOL_VERSION } from './sync-protocol';

describe('busNamespace', () => {
  test('an app name that is already a subject token is kept as written', () => {
    expect(busNamespace('shop-front_2')).toBe('shop-front_2');
  });

  test('every character a subject token or a KV key cannot hold is escaped as `=XX`', () => {
    // `.` splits a token, `*` and `>` are wildcards, whitespace ends the subject.
    expect(busNamespace('a.b*c>d e/f')).toBe('a=2Eb=2Ac=3Ed=20e=2Ff');
    expect(busNamespace('@scope/app')).toBe('=40scope=2Fapp');
    // UTF-8 bytes, so a non-ASCII name is a token still.
    expect(busNamespace('caf\u00e9')).toBe('caf=C3=A9');
  });

  test('two distinct app names are never one namespace', () => {
    // Until the escape, `shop.eu` and `shop_eu` were both `shop_eu`: one app heard the other.
    const names = ['shop.eu', 'shop_eu', 'shop-eu', 'shop=eu', 'shop=2Eeu', 'shop eu', '', '='];
    expect(new Set(names.map(busNamespace)).size).toBe(names.length);
  });

  test('a lone surrogate is escaped as itself, never as the U+FFFD UTF-8 would replace it with', () => {
    const names = ['a\uD800', 'a\uFFFD', 'a\uDC00', 'a\uD800\uDC00'];
    expect(new Set(names.map(busNamespace)).size).toBe(names.length);
    // Its code unit's three bytes (WTF-8): bytes no well-formed name encodes to.
    expect(busNamespace('a\uD800')).toBe('a=ED=A0=80');
  });

  test('an empty name is a token still: never `x.app..x.change`', () => {
    expect(busNamespace('')).toBe('=');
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

// The mark a bare copy carries in its payload, for a client that drops headers. Every 32.0
// receiver must read the marked frame exactly as the unmarked one: that is what keeps the bridge.
describe('markedPayload', () => {
  const handover = encodeHandover({ producer: 'r1', seq: 3, through: '0/9' });
  const resync = encodeResync({ producer: 'r1', reason: 'slot recreated' });
  const frame = JSON.stringify({ type: 'events', v: PROTOCOL_VERSION, channel: 'room', event: {} });

  test('every byte of the frame is kept; the mark goes before the closing bracket', () => {
    expect(markedPayload('{"a":1}', 'shop')).toBe('{"a":1,"x-ultimate-app":"shop"}');
    expect(markedPayload('{}', 'shop')).toBe('{"x-ultimate-app":"shop"}');
    expect(markedPayload('["t1"]', 'shop')).toBe('["t1",{"x-ultimate-app":"shop"}]');
    expect(markedPayload('[]', 'shop')).toBe('[{"x-ultimate-app":"shop"}]');
    // A large integer survives: no parse and re-stringify.
    expect(markedPayload('{"n":9007199254740993}', 'a')).toStartWith('{"n":9007199254740993,');
  });

  test('a payload that is neither object nor array is left alone, and is not marked', () => {
    for (const payload of ['plain', '"text"', '42', 'null', '']) {
      expect(markedPayload(payload, 'shop')).toBe(payload);
      expect(isMarkedPayload(payload)).toBe(false);
    }
  });

  test('a 32.0 reader decodes the marked frame as the unmarked one', () => {
    expect(parseHandover(markedPayload(handover, 'shop'))).toEqual(parseHandover(handover));
    expect(parseResync(markedPayload(resync, 'shop'))).toEqual(parseResync(resync));
    expect(decode(markedPayload(frame, 'shop'))).toEqual(decode(frame));
  });

  test('isMarkedPayload: only the mark, with a string, at the top level', () => {
    expect(isMarkedPayload(markedPayload('{"a":1}', 'shop'))).toBe(true);
    expect(isMarkedPayload(markedPayload('["t"]', 'shop'))).toBe(true);
    expect(isMarkedPayload('{"a":1}')).toBe(false);
    expect(isMarkedPayload('{"x-ultimate-app":1}')).toBe(false);
    expect(isMarkedPayload('{"e":{"x-ultimate-app":"shop"}}')).toBe(false);
  });
});
