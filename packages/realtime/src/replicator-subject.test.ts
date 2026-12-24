// The tenant is the one token of a change's subject the app's data spells. NATS ends a subject at a
// space and a command at a line break, so an id holding either lost the change it was on.

import { expect, test } from 'bun:test';
import { changeSubject } from './replicator-subject';
import { changeFor, ODD } from './replicator-subject-fixture';

test('an id a uuid, a slug or a dotted name spells is on the wire as it always was', () => {
  for (const id of ['org-1', '0193d9a4-7e2b-7c11-8000-0a1b2c3d4e5f', 'acme_eu', 'acme.eu'])
    expect(changeSubject(changeFor(id))).toBe(`x.change.posts.${id}`);
  expect(changeSubject(changeFor(null))).toBe('x.change.posts._');
});

test('any other id is one plain token, and no two share one', () => {
  const subjects = ODD.map((id) => changeSubject(changeFor(id)));
  for (const subject of subjects) expect(subject).toMatch(/^x\.change\.posts\.[\w-]+$/);
  expect(new Set(subjects).size).toBe(ODD.length);
});
