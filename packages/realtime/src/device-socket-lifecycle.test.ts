// `deviceSocket()` in the process around it: attached once, drained by the shutdown in the two
// phases a sync node uses, and refused by code where the declaration or the caller is wrong.

import { afterEach, describe, expect, test } from 'bun:test';
import {
  configureLifecycle,
  drain,
  isUltimateError,
  onShutdown,
  resetLifecycle,
  shutdownHookCount,
} from '@ultimat3/core';
import {
  deviceActor,
  manualScheduler,
  ORG_A,
  testClock,
  upgradeRequest,
  upgradeTarget,
} from './device-fixture';
import { deviceSocket, forgetDeviceSockets } from './device-socket';
import { InProcessTransport } from './fanout';

/** `drain()`'s own default, which the shutdown hook leaves it at. */
const DEFAULT_GRACE_MS = 5_000;
const caller = { actor: deviceActor('caller', ORG_A) };
let paths = 0;

afterEach(() => {
  resetLifecycle();
  forgetDeviceSockets();
});

const declare = (extra: { allowedOrigins?: readonly string[] } = {}) => {
  paths += 1;
  return deviceSocket({
    path: `/device-life-${paths}`,
    resolveToken: () => ({ actor: deviceActor('dev-owner', ORG_A), deviceId: 'dev-1' }),
    onFrame: () => undefined,
    ...extra,
  });
};

const codeOf = async (work: () => unknown): Promise<string> => {
  try {
    await work();
  } catch (error) {
    return isUltimateError(error) ? error.code : 'not coded';
  }
  return expect.unreachable('it was not refused');
};

async function attached(serve = true) {
  const clock = testClock();
  const timers = manualScheduler(clock);
  const link = declare();
  const options = { transport: new InProcessTransport(), clock, schedule: timers.schedule, serve };
  const attachment = await link.attach(options);
  const target = upgradeTarget(link.websocket);
  const dial = () => link.fetch(upgradeRequest(link.path, 'tok'), target);
  return { link, options, attachment, timers, dial, target };
}

describe('unit · deviceSocket and the process shutdown', () => {
  test('accept sheds new dials, then inflight hands the held sockets a slot and closes them', async () => {
    configureLifecycle({ readinessGraceMs: 0 });
    const { link, timers, dial, target, attachment } = await attached();
    expect(await dial()).toBeUndefined();
    const [ws] = target.sockets;
    // Between the two phases of the socket: shed already, and nobody closed yet.
    let between: unknown;
    onShutdown(
      'between',
      async () => {
        between = [(await dial())?.status, ws?.closed];
        // The grace the drain is about to wait is a timer of this test's clock; two silent beats
        // later the sweep would close the socket for another reason.
        setTimeout(() => timers.advance(DEFAULT_GRACE_MS), 0);
      },
      { phase: 'accept' },
    );
    await drain('SIGTERM');

    expect(between).toEqual([503, null]);
    expect(ws?.sent.at(-1)).toMatchObject({ type: 'reconnect' });
    expect(ws?.closed?.code).toBe(1001);
    expect(link.connected).toBe(0);
    attachment.stop();
  });

  test('stop() takes both hooks back, and a process that serves no device registers none', async () => {
    const before = shutdownHookCount();
    const serving = await attached();
    expect(shutdownHookCount()).toBe(before + 2);
    serving.attachment.stop();
    expect(shutdownHookCount()).toBe(before);
    const sender = await attached(false);
    expect(shutdownHookCount()).toBe(before);
    sender.attachment.stop();
  });
});

describe('unit · deviceSocket refusals', () => {
  test('a second attach in one process is X_CONFIG_INVALID; after stop() it attaches again', async () => {
    const { link, options, attachment } = await attached();
    expect(await codeOf(() => link.attach(options))).toBe('X_CONFIG_INVALID');
    attachment.stop();
    (await link.attach(options)).stop();
  });

  test('disconnect before the process attached a bus is X_DEVICE_OFFLINE, never a false', async () => {
    const link = declare();
    expect(await codeOf(() => link.disconnect?.(caller, 'dev-1', 'revoked'))).toBe(
      'X_DEVICE_OFFLINE',
    );
  });

  test.each(['www.example.com', 'null', 'mailto:ops@example.com'])(
    'allowedOrigins holding %s is refused where it is declared',
    async (origin) => {
      const allowed = 'https://www.example.com';
      expect(await codeOf(() => declare({ allowedOrigins: [allowed, origin] }))).toBe(
        'X_CONFIG_INVALID',
      );
    },
  );

  test.each([0, -1, 86_400_000])('a request deadline of %p is refused', async (ms) => {
    const { link, attachment } = await attached();
    expect(await codeOf(() => link.request(caller, 'dev-1', {}, { deadlineMs: ms }))).toBe(
      'X_CONFIG_INVALID',
    );
    attachment.stop();
  });
});
