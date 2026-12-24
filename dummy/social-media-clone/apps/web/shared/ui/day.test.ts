// unit — a day inside a sentence is the day alone, in UTC: no clock time beside it, and the same
// date for every reader.

import { expect, unitTest } from '@ultimat3/testing';
import { day } from './day';

unitTest('a day is the UTC date, with no time', () => {
  expect(day(new Date('2026-02-01T03:00:00Z'))).toBe('Feb 1, 2026');
  expect(day(new Date('2026-02-01T23:59:59Z'))).toBe('Feb 1, 2026');
});
