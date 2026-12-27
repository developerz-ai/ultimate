// What one gate run keeps of the blanked texts its guards share: one budget over all keys, by the text
// and the function that was asked.

import { expect, test } from 'bun:test';
import { guardSources } from './guard-sources';

test.each([false, true])('one budget for the run, whatever the keys, shared: %s', (keyed) => {
  // Three texts of ten characters with their answers fit, and what each answer costs beside them.
  const memo = guardSources('.', [], 3 * (10 + 10 + 64)).memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  const calls: number[] = [];
  const blanks = [0, 1, 2, 3].map((index) => (text: string) => {
    calls.push(index);
    return text.toUpperCase();
  });
  const ask = (index: number): void => {
    const blank = blanks[index] ?? expect.unreachable('no such blanker');
    const text = String(index).padStart(10, 'x');
    expect(memo(blank, text, keyed ? `app:${index}` : undefined)).toBe(text.toUpperCase());
  };
  for (const index of [0, 1, 2, 0, 1, 2]) ask(index);
  expect(calls).toEqual([0, 1, 2]);
  // A fourth, under a key of its own too, takes the place of the oldest and of no other.
  for (const index of [3, 1, 2, 3, 0]) ask(index);
  expect(calls).toEqual([0, 1, 2, 3, 0]);
});

test('a second answer about a text counts too, and goes with it', () => {
  const memo = guardSources('.', [], 10 + 2 * (10 + 64)).memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  const calls: string[] = [];
  const as = (name: string) => (text: string) => {
    calls.push(`${name}:${text.charAt(0)}`);
    return text;
  };
  const [one, two] = [as('one'), as('two')];
  const [a, b] = ['a'.repeat(10), 'b'.repeat(10)];
  for (const blank of [one, two, one, two]) memo(blank, a);
  expect(calls).toEqual(['one:a', 'two:a']);
  memo(one, b);
  memo(one, a);
  expect(calls).toEqual(['one:a', 'two:a', 'one:b', 'one:a']);
});

test('unkeyed masks never alias a different function over identical text', () => {
  const memo = guardSources('.').memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  const calls: string[] = [];
  const upper = (text: string): string => {
    calls.push('upper');
    return text.toUpperCase();
  };
  const lower = (text: string): string => {
    calls.push('lower');
    return text.toLowerCase();
  };
  expect(memo(upper, 'Text')).toBe('TEXT');
  expect(memo(lower, 'Text')).toBe('text');
  expect(memo(upper, 'Text')).toBe('TEXT');
  expect(calls).toEqual(['upper', 'lower']);
});

test('an answer larger than the whole budget is given and not kept', () => {
  const memo = guardSources('.', [], 100).memoBlank;
  if (memo === undefined) return expect.unreachable('the runner has no text memo');
  let calls = 0;
  const blank = (text: string): string => {
    calls += 1;
    return text;
  };
  const text = 'a'.repeat(200);
  expect([memo(blank, text), memo(blank, text)]).toEqual([text, text]);
  expect(calls).toBe(2);
  expect([memo(blank, 'a'), memo(blank, 'a')]).toEqual(['a', 'a']);
  expect(calls).toBe(3);
});
