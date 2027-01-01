// What a device socket still does once its grant ended. Nothing new under the old actor: no frame,
// not one that was waiting its turn, and no request, from the instant the grant names and not from
// the sweep that notices. And what it owes: with `finishExpiredMs`, the answers to requests it
// holds, until the last of them or the deadline, which a timer keeps and not the next beat.

import { afterEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import {
  deviceActor,
  type FakeDeviceWs,
  manualScheduler,
  testClock,
  upgradeRequest,
  upgradeTarget,
} from './device-fixture';
import type { DeviceFrameHandler } from './device-host';
import { type DeviceAttachment, deviceSocket, forgetDeviceSockets } from './device-socket';
import { InProcessTransport } from './fanout';

const ORG = '00000000-0000-7000-8000-0000000000a1';
const BEAT = 10_000;
/** The grant ends on the second beat. */
const GRANT = 2 * BEAT;

const attachments: DeviceAttachment[] = [];
let paths = 0;

afterEach(() => {
  for (const attachment of attachments.splice(0)) attachment.stop();
  forgetDeviceSockets();
});

const flush = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

const requestsTo = (ws: FakeDeviceWs) =>
  ws.sent.filter(
    (frame): frame is { type: 'request'; id: string; frame: unknown } =>
      (frame as { type?: string }).type === 'request',
  );

/** A device whose grant ends after `GRANT`, one beat into it, and one request handed to it. */
async function holding(
  options: { finishExpiredMs?: number; onFrame?: DeviceFrameHandler; request?: boolean } = {},
) {
  const clock = testClock();
  const timers = manualScheduler(clock);
  paths += 1;
  const link = deviceSocket({
    path: `/device-expiry-${paths}`,
    resolveToken: () => ({
      actor: deviceActor('owner', ORG),
      deviceId: 'dev-1',
      expiresAt: clock.now().getTime() + GRANT,
    }),
    onFrame: options.onFrame ?? (() => undefined),
    heartbeatMs: BEAT,
    finishExpiredMs: options.finishExpiredMs,
  });
  attachments.push(
    await link.attach({
      transport: new InProcessTransport(),
      clock,
      rng: () => 0.5,
      schedule: timers.schedule,
      serve: true,
      lifecycle: false,
    }),
  );
  const target = upgradeTarget(link.websocket);
  await link.fetch(upgradeRequest(link.path, 'token'), target);
  await flush();
  const ws = target.sockets.at(-1);
  if (ws === undefined) return expect.unreachable('no socket opened');
  const say = (frame: unknown) => link.websocket.message(ws, JSON.stringify(frame));
  const ask = (cmd: string): Promise<unknown> =>
    link
      .request({ actor: deviceActor('caller', ORG) }, 'dev-1', { cmd }, { deadlineMs: 120_000 })
      .catch((error: unknown) => error);
  timers.advance(BEAT);
  say({ type: 'beat' });
  const answer = options.request === false ? undefined : ask('write');
  await flush();
  const respond = () => say({ type: 'response', id: requestsTo(ws)[0]?.id, frame: { ok: true } });
  return { clock, timers, ws, say, ask, answer, respond };
}

const delivered = (error: unknown) =>
  isUltimateError(error) ? [error.code, error.meta?.['delivered']] : 'not coded';
const EXPIRED = { code: 1008, reason: 'grant expired' };
const REFUSED = { type: 'error', code: 'X_SOCKET_UNAUTHENTICATED' };

describe('unit · a device socket whose grant ended', () => {
  test('is closed at once by default, and its caller cannot know whether it ran', async () => {
    const { ws, timers, answer } = await holding();
    timers.advance(BEAT);
    expect(ws.closed).toEqual(EXPIRED);
    expect(delivered(await answer)).toEqual(['X_DEVICE_OFFLINE', true]);
  });

  test('takes no frame from the instant it ended, before any sweep saw it', async () => {
    const frames: unknown[] = [];
    const { clock, ws, say } = await holding({
      request: false,
      onFrame: ({ frame }) => void frames.push(frame),
    });
    say({ type: 'frame', frame: 'in time' });
    await flush();
    clock.advance(BEAT);
    say({ type: 'frame', frame: 'late' });
    await flush();
    expect(frames).toEqual(['in time']);
    expect(ws.sent.at(-1)).toEqual(REFUSED);
    expect(ws.closed).toEqual(EXPIRED);
  });

  test('and is handed no request from then on', async () => {
    const { clock, ws, ask } = await holding({ request: false });
    clock.advance(BEAT);
    // Nothing was handed over, so whoever asked may ask again once the device is back.
    expect(delivered(await ask('next'))).toEqual(['X_DEVICE_OFFLINE', false]);
    expect(requestsTo(ws)).toEqual([]);
    expect(ws.closed).toEqual(EXPIRED);
  });

  test('does not start a frame that was waiting its turn when it ended', async () => {
    const started: unknown[] = [];
    let release = (): void => undefined;
    const { ws, timers, say, respond } = await holding({
      finishExpiredMs: 60_000,
      onFrame: async ({ frame }) => {
        started.push(frame);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { done: frame };
      },
    });
    say({ type: 'frame', frame: 'slow' });
    say({ type: 'frame', frame: 'queued' });
    await flush();
    timers.advance(BEAT);
    release();
    await flush();
    expect(started).toEqual(['slow']);
    // The one that ran is answered, and the one that did not is refused: neither is silent.
    expect(ws.sent.slice(-2)).toEqual([{ type: 'frame', frame: { done: 'slow' } }, REFUSED]);
    respond();
    expect(ws.closed).toEqual(EXPIRED);
  });
});

describe('unit · finishExpiredMs', () => {
  test('stays for the answer, is handed nothing new, and closes with it', async () => {
    const { ws, timers, ask, answer, respond } = await holding({ finishExpiredMs: 30_000 });
    timers.advance(BEAT);
    expect(ws.closed).toBeNull();
    expect(delivered(await ask('next'))).toEqual(['X_DEVICE_OFFLINE', false]);
    expect(requestsTo(ws)).toHaveLength(1);
    respond();
    expect(await answer).toEqual({ ok: true });
    expect(ws.closed).toEqual(EXPIRED);
  });

  test('a deadline between two beats closes it then, and not at the next one', async () => {
    const { ws, timers, answer } = await holding({ finishExpiredMs: 3_000 });
    timers.advance(BEAT);
    timers.advance(2_999);
    expect(ws.closed).toBeNull();
    timers.advance(1);
    expect(ws.closed).toEqual(EXPIRED);
    expect(delivered(await answer)).toEqual(['X_DEVICE_OFFLINE', true]);
  });

  test('a deadline some beats away holds while the device beats', async () => {
    const { ws, timers, say, answer } = await holding({ finishExpiredMs: 2 * BEAT });
    timers.advance(BEAT);
    say({ type: 'beat' });
    timers.advance(BEAT);
    expect(ws.closed).toBeNull();
    say({ type: 'beat' });
    timers.advance(BEAT);
    expect(ws.closed).toEqual(EXPIRED);
    expect(delivered(await answer)).toEqual(['X_DEVICE_OFFLINE', true]);
  });

  test('an answer at the deadline is late, though its timer has not run yet', async () => {
    const { clock, ws, timers, answer, respond } = await holding({ finishExpiredMs: 3_000 });
    timers.advance(BEAT);
    clock.advance(3_000);
    respond();
    expect(ws.closed).toEqual(EXPIRED);
    expect(delivered(await answer)).toEqual(['X_DEVICE_OFFLINE', true]);
  });

  test('its timer goes with the socket', async () => {
    const { timers, respond } = await holding({ finishExpiredMs: 3_000 });
    const beatOnly = timers.pending;
    timers.advance(BEAT);
    expect(timers.pending).toBe(beatOnly + 1);
    respond();
    expect(timers.pending).toBe(beatOnly - 1);
  });

  test('a bound that is no time a request may take is refused at declaration', async () => {
    for (const finishExpiredMs of [-1, Number.NaN, 600_001]) {
      await expect(holding({ finishExpiredMs })).rejects.toThrow('finishExpiredMs');
    }
  });
});
