// "No two ranges overlap" as the wiki writes it, on the memory driver an app's unit test runs on.

import { afterAll, expect, test } from 'bun:test';
import { memoryDriver } from './database';
import { answersOf, at, RANGES, ROOM, roomsOn } from './overlap-recipe-fixture';
import { clearRegistry } from './registry';

afterAll(() => {
  clearRegistry();
});

test('which ranges overlap, and one booking out of ten at once', async () => {
  expect(await answersOf(memoryDriver())).toEqual({ found: RANGES, booked: 1, kept: 1 });
});

test('a range the wrong way round is refused before it is written', async () => {
  const { book } = roomsOn(memoryDriver());
  await expect(book(ROOM, at(12), at(10))).rejects.toBeUltimateError('X_INVARIANT_VIOLATED');
});
