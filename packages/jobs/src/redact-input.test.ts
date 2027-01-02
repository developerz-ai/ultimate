// What an operator may read of a job's payload: the keys the logger hides, hidden here too.

import { expect, test } from 'bun:test';
import { redactInput } from './redact-input';

test('a key the app declared secret is masked at any depth, in a list too', () => {
  expect(redactInput({ to: 'ada', rows: [{ id: 7, password: 'hunter2' }] })).toEqual({
    to: 'ada',
    rows: [{ id: 7, password: '[redacted]' }],
  });
});

// The copy is masked, and `JSON.stringify` asks a `toJSON` it finds there for what to write instead.
test('a `toJSON` of a record’s own does not put back what was masked', () => {
  const raw = { name: 'ada', password: 'hunter2' };
  const read = redactInput({ user: { ...raw, toJSON: () => raw } });
  expect(JSON.parse(JSON.stringify(read))).toEqual({
    user: { name: 'ada', password: '[redacted]' },
  });
});
