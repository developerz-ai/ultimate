// A part of a subject the app's data spells, whatever its length: ordinary ids as 33.1 wrote them,
// so nodes of both builds hear each other through a roll, and a text of any size as one short name.

import { describe, expect, test } from 'bun:test';
import type { ChangeEvent } from './changefeed';
import { encodeToken } from './nats-kv';
import { assertSubject, MAX_SUBJECT_BYTES, subjectToken } from './nats-wire';
import { changeSubject } from './replicator-subject';

const LONG = [
  'a'.repeat(257),
  'a'.repeat(3_900),
  `${'a'.repeat(3_899)}b`,
  'Acme Corp '.repeat(300),
  'ż'.repeat(2_000),
  'a.'.repeat(1_999).concat('a'),
  '\r\nPUB x 0\r\n'.repeat(500),
];

describe('subjectToken()', () => {
  test('what 33.1 put on the wire for an id, up to 256 characters, is what is there now', () => {
    for (const id of ['org-1', '0193d9a4-7e2b-7c11-8000-0a1b2c3d4e5f', 'acme.eu', 'a'.repeat(256)])
      expect(subjectToken(id)).toBe(id);
    expect(subjectToken('')).toBe('_');
  });

  test('past that it is one short token of a fixed size, the same for the same text and no other', () => {
    const tokens = LONG.map(subjectToken);
    for (const token of tokens) expect(token).toMatch(/^~[\w-]{43}$/);
    expect(new Set(tokens).size).toBe(LONG.length);
    expect(LONG.map(subjectToken)).toEqual(tokens);
  });

  test('no other value spells a digest: `~` is encoded wherever an id holds one', () => {
    for (const long of LONG) expect(subjectToken(subjectToken(long))).not.toBe(subjectToken(long));
  });

  // Whoever may choose its own tenant id chose another's: a consumer filtering by this token got both.
  test('an id spelled as another one’s token is not on that one’s subject', () => {
    const texts = ['Acme Corp', 'żółw', 'a..b', '', 'Acme Corp '.repeat(300)];
    const spelled = texts.flatMap((text) => [encodeToken(text), subjectToken(text)]);
    const all = [...new Set([...texts, ...spelled, ...spelled.map(subjectToken)])];
    expect(new Set(all.map(subjectToken)).size).toBe(all.length);
  });
});

test('a change goes out under a subject the wire carries, whatever its tenant and table are', () => {
  for (const text of LONG) {
    const change = { table: text, orgId: text, op: 'insert' } as ChangeEvent;
    const subject = changeSubject(change);
    assertSubject(subject);
    expect(subject.length).toBeLessThan(MAX_SUBJECT_BYTES / 10);
  }
});
