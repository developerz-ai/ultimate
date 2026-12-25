// A refusal's `fix:` is a call to paste, so the deadline it prints must be one `request()` accepts:
// doubling a deadline already past half the ceiling printed a call that throws X_CONFIG_INVALID.
// And a wire refusal names the side to update: an unversioned node is the old one, not the agent.

import { describe, expect, test } from 'bun:test';
import {
  DeviceOfflineError,
  DeviceRequestTimeoutError,
  DeviceWireVersionError,
} from './device-errors';

const fixFor = (deadlineMs: number): string =>
  new DeviceRequestTimeoutError({ path: '/link', deviceId: 'dev-1', deadlineMs }).fix;

describe('unit · X_DEVICE_REQUEST_TIMEOUT fix', () => {
  test('doubles a short deadline', () => {
    expect(fixFor(30_000)).toContain('{ deadlineMs: 60000 }');
  });

  test('never suggests a deadline past the 600000ms ceiling', () => {
    expect(fixFor(400_000)).toContain('{ deadlineMs: 600000 }');
    expect(fixFor(600_000)).toContain('{ deadlineMs: 600000 }');
  });
});

describe('unit · X_DEVICE_OFFLINE delivery state', () => {
  const offline = (delivered?: boolean): DeviceOfflineError =>
    new DeviceOfflineError({
      path: '/link',
      deviceId: 'dev-1',
      reason: 'the device disconnected',
      ...(delivered === undefined ? {} : { delivered }),
    });

  test('reads as delivered when the producer says nothing: a retry is safe only when known to be', () => {
    expect(offline().delivered).toBe(true);
  });

  test('the serialized error says it too: a stored failure has no property to read', () => {
    for (const delivered of [true, false]) {
      expect(JSON.parse(JSON.stringify(offline(delivered))).meta).toEqual({ delivered });
    }
  });

  test('the fix offers a plain retry only where nothing was handed over', () => {
    expect(offline(false).fix).toContain('then retry deviceLink.request(');
    expect(offline(true).fix).toContain('ask it whether the request ran before');
    expect(offline(true).cause).toContain('may have run the request');
  });

  test('reports delivered when the frame was handed over', () => {
    expect(offline(true).delivered).toBe(true);
  });

  test('reports not delivered explicitly', () => {
    expect(offline(false).delivered).toBe(false);
  });
});

describe('unit · X_DEVICE_WIRE_VERSION names the side that is behind', () => {
  test('a newer node: the agent updates', () => {
    const error = new DeviceWireVersionError({ spoken: 1, node: 2 });
    expect(error.cause).toContain('device wire v2');
    expect(error.fix).toContain('on the agent side');
  });

  test('a hello with no v: the node updates, and no version is invented for it', () => {
    const error = new DeviceWireVersionError({ spoken: 1, node: null });
    expect(error.code).toBe('X_DEVICE_WIRE_VERSION');
    expect(error.cause).toContain('no device wire version');
    expect(error.cause).not.toContain('vnull');
    expect(error.fix).toContain('on the node side');
  });
});
