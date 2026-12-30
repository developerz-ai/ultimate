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

const refusal = (asked: string) =>
  new SocketOriginRefusedError({ reason: 'x', asked, admitted: ['https://old.example.com'] });
const lines = () =>
  warn.mock.calls.map(
    ([event, fields]): Readonly<Record<string, unknown>> => ({ event, ...fields }),
  );

test('the first refusal is said, with the origin that asked and the edit that admits it', () => {
  new OriginRefusals(frozenClock(0)).refused(refusal('https://app.example.com'));
  const [line] = lines();
  expect(line).toMatchObject({
    event: 'sync.origin_refused',
    code: 'X_SOCKET_ORIGIN_REFUSED',
    unsaid: 0,
  });
  expect(line?.['cause']).toContain('asked from https://app.example.com; this node admits only');
  expect(line?.['fix']).toStartWith('export APP_URL=https://app.example.com ');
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
  expect(lines().at(-1)?.['fix']).toStartWith('export APP_URL=https://app.example.com ');
  expect(lines().at(-1)?.['unsaid']).toBe(992);
});
