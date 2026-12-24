// The generator's claims: every sample is accepted by its own pattern, the same seed replays, and
// a pattern past the subset yields nothing rather than a guess. Moved here from
// `@ultimat3/testing`'s `seed-pattern-sample.test.ts` with the generator.

import { describe, expect, test } from 'bun:test';
import { patternSamples } from './sample-pattern';

const accepted = (pattern: RegExp, seed = 0xa1b2c3d4): readonly string[] => {
  const samples = patternSamples(pattern, seed);
  for (const sample of samples)
    expect({ sample, ok: pattern.test(sample) }).toEqual({ sample, ok: true });
  return samples;
};

describe('patternSamples', () => {
  test.each([
    /^ORD-\d{4}$/,
    /^[a-z][a-z0-9-]{2,30}$/,
    /^(draft|live|archived)$/,
    /^\+?[0-9]{7,15}$/,
    /^[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3}$/,
    /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/,
    /^v\d+\.\d+\.\d+(-[a-z]+)?$/,
    /^#[0-9a-fA-F]{6}$/,
    /^(?<area>\d{3})-\d{4}$/,
    /^[a-z]+$/i,
    /^\x41B[-_.]*?$/,
    /^.{3}$/,
  ])('every sample of %s is accepted by the pattern it came from', (pattern) => {
    expect(accepted(pattern).length).toBeGreaterThan(0);
  });

  test.each([
    /^\d{4}-\d{2}-\d{2}$/,
    /^\d{4}-(0[1-9]|1[0-2])$/,
    /^[0-9a-f]{64}$/,
    /^[0-9a-f]{96}$/,
    /^\d{9}$/,
    /^[A-Za-z0-9_-]{43}$/,
  ])('the shapes a real app declares — %s — yield a value', (pattern) => {
    expect(accepted(pattern).length).toBeGreaterThan(0);
  });

  test('the same seed draws the same samples; another seed draws others', () => {
    const pattern = /^[a-z]{4}-\d{3}$/;
    expect(patternSamples(pattern, 1)).toEqual(patternSamples(pattern, 1));
    expect(patternSamples(pattern, 1)).not.toEqual(patternSamples(pattern, 2));
  });

  test('samples are distinct, up to the count asked for', () => {
    const samples = patternSamples(/^[a-z]{6}$/, 7, 5);
    expect(samples).toHaveLength(5);
    expect(new Set(samples).size).toBe(5);
  });

  test('a two-value pattern yields both values and stops', () => {
    expect([...patternSamples(/^(yes|no)$/, 7)].sort()).toEqual(['no', 'yes']);
  });

  test.each([/^(?=a)a$/, /^(?!a)b$/, /^(a)\1$/, /\bword\b/, /^\p{L}+$/u, /^a{$/])(
    '%s is past the subset: no sample, never a guess',
    (pattern) => {
      expect(patternSamples(pattern, 7)).toEqual([]);
    },
  );

  // No pattern holds a calendar: `7717-51-06` met this one, and every reader of a date refused it.
  test('a date-shaped sample is a day that exists, whoever declared the pattern', () => {
    const exists = (day: string): boolean =>
      day > '0001' && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
    for (const pattern of [
      /^\d{4}-\d{2}-\d{2}$/,
      /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
      /^2026-\d\d-\d\d$/,
    ]) {
      for (let seed = 0; seed < 200; seed += 1) {
        const samples = accepted(pattern, seed);
        expect(samples.length).toBeGreaterThan(0);
        expect([seed, samples.filter((day) => !exists(day))]).toEqual([seed, []]);
      }
    }
  });

  test('a short month, a leap day and the year 0 are held to, where the pattern could draw either', () => {
    const drawn = (pattern: RegExp): string[] => [
      ...new Set(Array.from({ length: 60 }, (_, seed) => patternSamples(pattern, seed)).flat()),
    ];
    expect(drawn(/^2026-04-(03|31)$/)).toEqual(['2026-04-03']);
    expect(drawn(/^(2024|2026)-02-(01|29)$/).sort()).toEqual([
      '2024-02-01',
      '2024-02-29',
      '2026-02-01',
    ]);
    // Postgres has no year 0.
    expect(drawn(/^[02]000-05-05$/)).toEqual(['2000-05-05']);
  });

  test('a day the calendar lacks gives way to any the pattern does take', () => {
    for (let seed = 0; seed < 60; seed += 1) {
      expect(patternSamples(/^2026-02-(29|28)$/, seed)).toEqual(['2026-02-28']);
      expect(patternSamples(/^2026-(02|03)-30$/, seed)).toEqual(['2026-03-30']);
    }
  });

  test('a day the calendar lacks is still offered where the pattern takes no other', () => {
    expect(patternSamples(/^9999-99-99$/, 7)).toEqual(['9999-99-99']);
  });

  test('a draw that crosses an anchor is never returned', () => {
    // `a^b` matches nothing; the walk can build "ab", and the judge refuses it.
    expect(patternSamples(/a^b/, 7)).toEqual([]);
  });
});
