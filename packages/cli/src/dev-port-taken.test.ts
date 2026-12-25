// Which refusal of a picked port is worth another pick. Every one carries `X_PORT_IN_USE`, so the
// code alone would start five children for a `METRICS_PORT` no pick can free.

import { expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { DevPortInUseError } from './dev-lock-errors';
import { endedByAnotherPort } from './dev-port-taken';
import { bindScrapePort, MetricsPortSharedError } from './metrics-endpoint';

const addressInUse = (): never => {
  throw Object.assign(new TypeError('in use'), { code: 'EADDRINUSE' });
};

/** What `run` throws: the refusal as its own thrower builds it. */
const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return expect.unreachable('nothing was thrown');
};

test('a METRICS_PORT somebody else holds is told once, never picked around', () => {
  const taken = thrownBy(() => bindScrapePort(9090, 'refuse', addressInUse, true));
  expect(taken).toBeUltimateError('X_PORT_IN_USE');
  expect(endedByAnotherPort(taken)).toBe(false);
});

test('the web port, and a scrape port that is one of the picked pair, are picked again', () => {
  expect(endedByAnotherPort(new DevPortInUseError({ port: 4000, suggestion: 4002 }))).toBe(true);
  const web = { role: 'web', port: 4000 };
  const shared = new MetricsPortSharedError({ port: 4000, with: web, reserved: [web], dev: true });
  expect(endedByAnotherPort(shared)).toBe(true);
});

test('another failure is not a taken port, whatever it says', () => {
  expect(endedByAnotherPort(thrownBy(addressInUse))).toBe(false);
  const other = new UltimateError({ code: 'X_DB_UNAVAILABLE', cause: 'down', fix: 'x doctor' });
  expect(endedByAnotherPort(other)).toBe(false);
});
