import { describe, expect, test } from 'bun:test';
import { relativeTimeText } from './relative-time-view';

const NOW = '2026-07-26T12:00:00.000Z';

const said = (value: string, locale = 'en', timeZone = 'UTC'): string =>
  relativeTimeText({ value, locale, timeZone, now: NOW });

describe('relativeTimeText', () => {
  test('picks the largest fitting unit in both directions', () => {
    expect(said('2026-07-26T11:58:00.000Z')).toBe('2 minutes ago');
    expect(said('2026-07-28T12:00:00.000Z')).toBe('in 2 days');
    expect(said('2025-07-26T12:00:00.000Z')).toBe('last year');
  });

  test('uses the injected locale, not an ambient one', () => {
    expect(said('2026-07-26T11:00:00.000Z')).toBe('1 hour ago');
    expect(said('2026-07-26T11:00:00.000Z', 'de')).toBe('vor 1 Stunde');
  });

  // was: a value that ROUNDS to the next unit is promoted to it — never "60 minutes ago"
  test('whole units only, never rounded up, and a calendar word only where it is true', () => {
    expect(said('2026-07-26T11:00:24.000Z')).toBe('59 minutes ago');
    // 18 and 23 months back: one whole year each, and only one of them was last year.
    expect(said('2025-01-26T12:00:00.000Z')).toBe('last year');
    expect(said('2024-08-26T12:00:00.000Z')).toBe('1 year ago');
  });

  test('the 31st of January is not "next month" on the 1st, nor two years ago "last year"', () => {
    const from = (now: string, value: string): string =>
      relativeTimeText({ value, now, locale: 'en', timeZone: 'UTC' });
    expect(from('2026-01-01T00:00:00.000Z', '2026-01-31T00:00:00.000Z')).toBe('in 4 weeks');
    expect(from('2026-02-01T00:00:00.000Z', '2024-12-01T00:00:00.000Z')).toBe('1 year ago');
  });

  test('a day is a midnight crossed in the reader’s zone, not a block of 24 hours', () => {
    // 25 hours ago: two midnights back in Auckland, one in UTC.
    const at = '2026-07-25T11:00:00.000Z';
    expect(said(at)).toBe('yesterday');
    expect(said(at, 'en', 'Pacific/Auckland')).toBe('2 days ago');
  });

  test('sub-second deltas read as now, not as "0 seconds ago"', () => {
    expect(said(NOW)).toBe('now');
  });
});
