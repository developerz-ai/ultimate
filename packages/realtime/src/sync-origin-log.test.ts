// What the node's log says of upgrades refused by origin: enough to find a wrong `APP_URL`, and never
// a line per dial for whoever dials with a made-up header.

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { frozenClock, logger } from '@ultimat3/core';
import { SocketOriginRefusedError } from './errors';
import { OriginRefusals } from './sync-origin-log';

let warn: ReturnType<typeof spyOn<typeof logger, 'warn'>>;
beforeEach(() => {
  warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

/** A sample is drawn: the same one in every run. */
const seeded = (seed: number) => (): number => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed / 2_147_483_647;
};

const refusal = (asked: string) =>
  new SocketOriginRefusedError({ reason: 'x', asked, admitted: ['https://old.example.com'] });
const lines = () =>
  warn.mock.calls.map(
    ([event, fields]): Readonly<Record<string, unknown>> => ({ event, ...fields }),
  );

test('the first refusal is said, with the origin that asked', () => {
  new OriginRefusals(frozenClock(0)).refused(refusal('https://app.example.com'));
  const [line] = lines();
  expect(line).toMatchObject({
    event: 'sync.origin_refused',
    code: 'X_SOCKET_ORIGIN_REFUSED',
    unsaid: 0,
  });
  expect(line?.['cause']).toContain('asked from https://app.example.com; this node admits only');
});

// Whoever dials writes that header. An agent that runs the `fix:` it is given would hand the app's
// sessions to the page that asked.
test('what asked is never in the command to run', () => {
  new OriginRefusals(frozenClock(0)).refused(refusal('https://evil.example.net'));
  const [line] = lines();
  expect(line?.['cause']).toContain('https://evil.example.net');
  expect(line?.['fix']).not.toContain('evil.example.net');
  expect(line?.['fix']).toStartWith('export APP_URL=https://www.example.com ');
});

test('every visitor of a misconfigured app is one line a minute, and the next says how many', () => {
  const clock = frozenClock(0);
  const refusals = new OriginRefusals(clock);
  for (let dial = 0; dial < 500; dial += 1) refusals.refused(refusal('https://app.example.com'));
  expect(lines()).toHaveLength(1);

  clock.advance(60_000);
  refusals.refused(refusal('https://app.example.com'));
  expect(lines().map((line) => line['unsaid'])).toEqual([0, 499]);
});

test("a scanner's made-up origins neither flood the log nor keep the app's own out of it for good", () => {
  const clock = frozenClock(0);
  const refusals = new OriginRefusals(clock);
  for (let dial = 0; dial < 1_000; dial += 1) refusals.refused(refusal(`https://x${dial}.test`));
  expect(lines()).toHaveLength(8);

  clock.advance(60_000);
  refusals.refused(refusal('https://app.example.com'));
  expect(lines().at(-1)?.['cause']).toContain('asked from https://app.example.com;');
  expect(lines().at(-1)?.['unsaid']).toBe(992);
});

// The app's own pages ask again and again, a made-up origin once: with every window full before they
// ask, that is what tells them apart.
test('one that never stops does not keep them out either, and the log stays at eight a minute', () => {
  const clock = frozenClock(0);
  const refusals = new OriginRefusals(clock, seeded(7));
  let dial = 0;
  const scan = (times: number): void => {
    for (let n = 0; n < times; n += 1) refusals.refused(refusal(`https://x${dial++}.test`));
  };
  const theirs = refusal('https://app.example.com');
  let heard: number | undefined;
  for (let minute = 0; minute < 120 && heard === undefined; minute += 1) {
    const before = lines().length;
    for (let visitor = 0; visitor < 4; visitor += 1) {
      scan(100);
      refusals.refused(theirs);
    }
    expect(lines().length - before).toBeLessThanOrEqual(8);
    if (lines().some((line) => line['cause'] === theirs.cause)) heard = minute;
    clock.advance(60_000);
  }
  expect(heard).toBeDefined();
});
