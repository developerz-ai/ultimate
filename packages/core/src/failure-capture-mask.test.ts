// Single responsibility: pins what a failure bundle keeps — a key declared secret is masked and
// listed, and a value an app's `redactValues()` pattern matches never survives into the bundle.

import { expect, test } from 'bun:test';
import { UltimateError } from './errors';
import { captureValue } from './failure-capture-mask';
import { REDACTED, redactValues } from './logger';

test('a credential key is masked and its path listed', () => {
  const captured = captureValue({ card: { password: 'hunter2' }, note: 'ok' });
  expect(captured.value).toEqual({ card: { password: REDACTED }, note: 'ok' });
  expect(captured.masked).toEqual(['card.password']);
});

test('a registered value pattern never survives into a captured bundle, at any depth', () => {
  redactValues([{ pattern: /rvcap_[0-9]{6}/g, replace: '[acct]' }]);
  const captured = captureValue({
    note: 'pay rvcap_123456 then rvcap_654321',
    items: [{ ref: 'rvcap_000111' }],
    top: 'rvcap_999999',
  });
  expect(JSON.stringify(captured.value)).not.toMatch(/rvcap_[0-9]{6}/);
  expect(captured.value).toEqual({
    note: 'pay [acct] then [acct]',
    items: [{ ref: '[acct]' }],
    top: '[acct]',
  });
  expect(captureValue('rvcap_424242').value).toBe('[acct]');
});

test('value selectors see array indices without changing the replay mask paths', () => {
  let passwordReads = 0;
  redactValues([
    {
      pattern: /^645321$/g,
      replace: '[ref]',
      when: (text: string, path: readonly (string | number)[]) =>
        text === '645321' &&
        path.length === 3 &&
        path[0] === 'items' &&
        path[1] === 1 &&
        path[2] === 'ref',
    },
  ]);
  const captured = captureValue({
    items: [
      { ref: 645321, password: 'one' },
      {
        ref: 645321,
        get password() {
          passwordReads += 1;
          return 'two';
        },
      },
    ],
  });
  expect(captured).toEqual({
    value: {
      items: [
        { ref: 645321, password: REDACTED },
        { ref: '[ref]', password: REDACTED },
      ],
    },
    masked: ['items[].password'],
  });
  expect(passwordReads).toBe(0);
});

test.each([765432, '765432'])('a scalar rewritten to REDACTED lists replay paths: %s', (value) => {
  redactValues([{ pattern: /^765432$/g, replace: REDACTED }]);
  expect(captureValue(value)).toEqual({ value: REDACTED, masked: ['(the value)'] });
  expect(captureValue({ items: [{ ref: value }, { ref: value }] })).toEqual({
    value: { items: [{ ref: REDACTED }, { ref: REDACTED }] },
    masked: ['items[].ref'],
  });
});

test('rendered dates and bytes use their field paths and list replay masks', () => {
  redactValues([
    {
      pattern: /^(?:2041-02-03T04:05:06\.000Z|\[41 bytes\])$/g,
      replace: REDACTED,
      when: (_text, path) => path.length === 1 && String(path[0]).startsWith('captured'),
    },
  ]);
  const date = new Date('2041-02-03T04:05:06Z');
  const capturedBytes = new Uint8Array(41);
  expect(captureValue({ capturedDate: date, keptDate: date, capturedBytes })).toEqual({
    value: { capturedDate: REDACTED, keptDate: date.toISOString(), capturedBytes: REDACTED },
    masked: ['capturedDate', 'capturedBytes'],
  });
});

test('what JSON cannot hold is still a bundle: a bigint, an invalid Date, bytes', () => {
  const captured = captureValue({
    big: 9_007_199_254_740_993n,
    at: new Date(Number.NaN),
    body: new Uint8Array(1_000_000),
  });
  expect(JSON.parse(JSON.stringify(captured.value))).toEqual({
    big: '9007199254740993',
    at: 'an invalid Date',
    body: '[1000000 bytes]',
  });
});

test('what cannot be read is named in its place, and what is beside it is kept', () => {
  const view = new DataView(new ArrayBuffer(8));
  // Transferred, its length is no longer there to read: `byteLength` throws.
  structuredClone(view.buffer, { transfer: [view.buffer] });
  const captured = captureValue({
    view,
    lazy: {
      get row(): never {
        throw new UltimateError({
          code: 'X_ENVELOPE_FIXTURE',
          cause: 'it is closed',
          fix: 'retry',
        });
      },
      id: 7,
    },
    revoked: [Object.freeze({ id: 8 }), revokedProxy()],
    password: 'hunter2',
  });
  expect(captured).toEqual({
    value: {
      view: 'a value that cannot be read',
      lazy: { row: 'a value that cannot be read', id: 7 },
      revoked: [{ id: 8 }, 'a value that cannot be read'],
      password: REDACTED,
    },
    masked: ['password'],
  });
});

test('an item of a list that cannot be read is that item, and the rest of the list is kept', () => {
  const items = Object.defineProperty([0, { id: 7, password: 'hunter2' }, 9], 0, {
    enumerable: true,
    // Not JSON, so the read throws.
    get: (): unknown => JSON.parse('closed'),
  });
  expect(captureValue({ items })).toEqual({
    value: { items: ['a value that cannot be read', { id: 7, password: REDACTED }, 9] },
    masked: ['items[].password'],
  });
});

// The copy is masked, and `JSON.stringify` asks a `toJSON` it finds there for what to write instead.
test('a `toJSON` of a record’s own does not put back what was masked', () => {
  const raw = { name: 'ada', password: 'hunter2' };
  const { value, masked } = captureValue({ user: { ...raw, toJSON: () => raw } });
  expect(JSON.parse(JSON.stringify(value))).toEqual({ user: { name: 'ada', password: REDACTED } });
  expect(masked).toEqual(['user.password']);
});

function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}
