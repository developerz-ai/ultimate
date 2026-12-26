// The `Date:` header is one instant whatever zone the server runs in. RFC 5322 §3.3 requires a zone;
// one that is missing is read as UTC here, where `new Date()` read it as the host's own.

import { afterEach, describe, expect, test } from 'bun:test';
import { inboundDate } from './inbound-date';

const before = process.env.TZ;

afterEach(() => {
  if (before === undefined) delete process.env.TZ;
  else process.env.TZ = before;
});

const NOON = '2026-08-09T12:34:56.000Z';

const readIn = (zone: string, value: string): string | undefined => {
  process.env.TZ = zone;
  return inboundDate(value)?.toISOString();
};

describe.each(['UTC', 'America/New_York', 'Pacific/Kiritimati'])('on a server in %s', (zone) => {
  test('the server really runs there', () => {
    const at = readIn(zone, 'Sun, 09 Aug 2026 12:34:56 +0000');
    expect(at).toBe(NOON);
    const hours = { UTC: 12, 'America/New_York': 8, 'Pacific/Kiritimati': 2 }[zone];
    expect(new Date(NOON).getHours()).toBe(hours ?? -1);
  });

  test.each([
    'Sun, 09 Aug 2026 12:34:56',
    'Sun, 09 Aug 2026 12:34:56 -0000',
    '9 Aug 2026 12:34:56',
    '  Sun, 09 Aug 2026 12:34:56  ',
    // A comment is no zone, and this one contradicts nothing the header says.
    'Sun, 09 Aug 2026 12:34:56 (CEST)',
    'Sun, 09 Aug 2026 12:34:56 (sent (from) the office)',
    'Sun, 09 Aug 2026 12:34:56 (a \\( that opens nothing)',
    '2026-08-09 12:34:56',
    '2026-08-09T12:34:56',
    '2026-08-09t12:34:56',
    // `date` and `asctime()`, the year last.
    'Sun Aug  9 12:34:56 2026',
    'Sun, 09 Aug 2026 12:34:56 PM',
    '12:34:56 09 Aug 2026',
    // A comment stands for a blank (RFC 5322 §3.2.2), also where it is the only one.
    'Sun, 09 Aug 2026(note)12:34:56',
  ])('%p names no zone and is read as UTC', (value) => {
    expect(readIn(zone, value)).toBe(NOON);
  });

  test.each([
    '2026/08/09',
    '2026-08-09',
    '2026-8-9',
    '08/09/2026',
    '09 Aug 2026',
    'Sun, 09 Aug 2026',
  ])('%p names no time either and is the start of that day in UTC', (value) => {
    expect(readIn(zone, value)).toBe('2026-08-09T00:00:00.000Z');
  });

  test.each([
    ['09 Aug 2026(comment)12:34:56 +0000', NOON],
    ['Sun, 09 Aug 2026(note)12:34:56 +0200', '2026-08-09T10:34:56.000Z'],
    ['09(note)Aug(a (nested) one)2026(note)12:34:56(note)+0200', '2026-08-09T10:34:56.000Z'],
    ['Sun, 09 Aug 2026 12(h):(m)34(m):56 +0200', '2026-08-09T10:34:56.000Z'],
    ['Aug 9, 2026 12:34:56 PM -0500', '2026-08-09T17:34:56.000Z'],
    ['Sun Aug  9 12:34:56 GMT+0200 2026', '2026-08-09T10:34:56.000Z'],
    ['09 Aug 2026 GMT', '2026-08-09T00:00:00.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 +0200', '2026-08-09T10:34:56.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 +0200 (CEST)', '2026-08-09T10:34:56.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 +0200 (sent \\) today)', '2026-08-09T10:34:56.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 +0200 (ends in \\\\)', '2026-08-09T10:34:56.000Z'],
    ['2026-08-09t12:34:56+02:00', '2026-08-09T10:34:56.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 +02:00', '2026-08-09T10:34:56.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 -0530', '2026-08-09T18:04:56.000Z'],
    ['Sun, 09 Aug 2026 12:34:56 GMT', NOON],
    ['Sun, 09 Aug 26 12:34 UT', '2026-08-09T12:34:00.000Z'],
    // The obsolete zones §4.3 still names.
    ['Sun, 09 Aug 2026 12:34:56 EST', '2026-08-09T17:34:56.000Z'],
    ['Sun Aug  9 12:34:56 PDT 2026', '2026-08-09T19:34:56.000Z'],
    ['2026-08-09T12:34:56Z', NOON],
    ['2026-08-09T12:34:56+02:00', '2026-08-09T10:34:56.000Z'],
  ])('%p keeps the zone it names', (value, instant) => {
    expect(readIn(zone, value)).toBe(instant);
  });

  test.each([
    'Sun, 09 Aug 2026 12:34:56 CEST',
    'not a date',
    'at 12:34',
    '',
    '(never closed \\',
    // What an open comment holds is nobody's to guess: the rest of the date may stand in it.
    '09 Aug 2026 12:34:56 (unclosed',
    'Sun, 09 Aug 2026 12:34:56 +0000 (unfinished',
    'Sun, 09 Aug 2026 12:34:56 +0000 (a (b)',
  ])('%p is no instant', (value) => {
    expect(readIn(zone, value)).toBeUndefined();
  });
});

test('a header nobody sent is no instant either', () => {
  expect(inboundDate(undefined)).toBeUndefined();
});
