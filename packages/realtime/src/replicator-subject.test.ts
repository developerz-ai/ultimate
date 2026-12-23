// The tenant is the one part of a change's subject the app's data spells: an ordinary id is on the
// wire as it always was, and any other text is one token a subject can carry.

import { expect, test } from 'bun:test';
import type { ChangeEvent } from './changefeed';
import { subjectToken } from './nats-kv';
import { changeSubject } from './replicator-subject';

const subjectFor = (orgId: string | null): string =>
  changeSubject({ table: 'posts', orgId } as ChangeEvent);

const ODD = ['Acme Corp', 'Acme Corp Ltd', 'acme\r\nPUB x 0', 'a..b', '.a', 'a.', 'żółw', '*', '>'];

const LONG = [
  'a'.repeat(257),
  'a'.repeat(4_100),
  `${'a'.repeat(4_099)}b`,
  'Acme Corp '.repeat(300),
  '\r\nPUB x 0\r\n'.repeat(500),
];

test('an id a uuid, a slug or a dotted name spells is on the wire as it always was', () => {
  for (const id of ['org-1', '0193d9a4-7e2b-7c11-8000-0a1b2c3d4e5f', 'acme.eu', 'a'.repeat(256)])
    expect(subjectFor(id)).toBe(`x.change.posts.${id}`);
  expect(subjectFor(null)).toBe('x.change.posts._');
  expect(subjectFor('')).toBe('x.change.posts._');
});

test('any other id is one plain token, and no two share one', () => {
  for (const id of ODD) expect(subjectFor(id)).toMatch(/^x\.change\.posts\.[\w-]+$/);
  expect(new Set(ODD.map(subjectFor)).size).toBe(ODD.length);
});

test('a long id is one short token of a fixed size, and no other id spells it', () => {
  for (const id of LONG) {
    expect(subjectFor(id)).toMatch(/^x\.change\.posts\.~[\w-]{43}$/);
    expect(subjectToken(subjectToken(id))).not.toBe(subjectToken(id));
  }
  expect(new Set(LONG.map(subjectFor)).size).toBe(LONG.length);
});
