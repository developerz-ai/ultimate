// A refusal's `fix:` is a call to paste, so the deadline it prints must be one `request()` accepts:
// doubling a deadline already past half the ceiling printed a call that throws X_CONFIG_INVALID.
// And a wire refusal names the side to update: an unversioned node is the old one, not the agent.

import { describe, expect, test } from 'bun:test';
import { DeviceRequestTimeoutError, DeviceWireVersionError } from './device-errors';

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
