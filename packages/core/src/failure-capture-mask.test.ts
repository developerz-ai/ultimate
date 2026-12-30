// Single responsibility: pins what a failure bundle keeps — a key declared secret is masked and
// listed, and a value an app's `redactValues()` pattern matches never survives into the bundle.

import { expect, test } from 'bun:test';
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

test("a matcher's `when` is told the field, through lists and records, in a bundle as in a log", () => {
  // Of this run alone: a matcher an earlier run of the file registered would rewrite it first.
  const probe = `rvcapw_${crypto.randomUUID().slice(0, 8)}n`;
  const asked: string[] = [];
  redactValues([
    {
      pattern: new RegExp(`${probe}[0-9]`, 'g'),
      replace: '[ref]',
      when: (match, path) => {
        asked.push(`${path.join('.')}=${match}`);
        return path.at(-1) !== 'id';
      },
    },
  ]);
  const captured = captureValue({ items: [{ id: `${probe}1`, ref: `${probe}2` }] });
  expect(captured.value).toEqual({ items: [{ id: `${probe}1`, ref: '[ref]' }] });
  expect(asked).toEqual([`items.id=${probe}1`, `items.ref=${probe}2`]);
  expect(captureValue(`${probe}3`).value).toBe('[ref]');
  expect(asked.at(-1)).toBe(`=${probe}3`);
});
