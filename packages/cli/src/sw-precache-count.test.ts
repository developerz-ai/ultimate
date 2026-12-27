// The line about the files a static export's worker fetches ahead. That the build prints it, and with
// which number, is `cmd-build-precache.test.ts`'s.

import { expect, test } from 'bun:test';
import { messageKeys } from './messages';
import { precachedRow } from './sw-precache-count';

test('unit · x build · the count is a line of the message catalog', () => {
  expect(messageKeys()).toContain('cli.build.precached');
  expect(precachedRow(37)).toBe('  precached  /sw.js  37 files, fetched ahead by every visitor');
});
