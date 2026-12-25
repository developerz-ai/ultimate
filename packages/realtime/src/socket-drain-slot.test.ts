// A draining node gives every socket its own moment to come back, so a deploy's sockets do not return
// at once (`drainPlan`). The page's half is the whole stack: the client, its host with a deadline on
// `open`, and the engine that holds the slot. The deadline was shorter than the slot, so everybody
// whose slot was later than 20 s came back together, at 20 s.

import { beforeEach, describe, expect, test } from 'bun:test';
import {
  answeringNode,
  engineFor,
  openPage,
  PlayedTime,
  settle,
  sharedWorker,
} from './socket-stack-fixture';
import { BROWSER_RECONNECT_MAX_MS, drainPlan, reconnectFrame } from './thundering-herd';

let time: PlayedTime;

beforeEach(() => {
  time = new PlayedTime();
});

describe('the slot a draining node gave a socket', () => {
  for (const spreadMs of [30_000, 120_000]) {
    test(`is kept by every page, over a spread of ${spreadMs / 1000} s`, async () => {
      const { dials, dial } = answeringNode(time);
      const clients = Array.from({ length: 12 }, () =>
        openPage(time, { engine: () => engineFor(time, dial) }),
      );
      await settle();
      expect(dials).toHaveLength(clients.length);
      const start = time.now;
      const plan = drainPlan(
        dials.map((_, index) => String(index)),
        { spreadMs, rng: () => 0.5 },
      );
      for (const [index, { afterMs }] of plan.entries()) {
        dials[index]?.deliver(reconnectFrame(afterMs, 'drain'));
      }
      await time.play(spreadMs + 2 * BROWSER_RECONNECT_MAX_MS);
      const back = dials.slice(clients.length).map((one) => one.at - start);
      expect(back).toHaveLength(clients.length);
      // In slot order, each one never before its slot, and soon after it.
      for (const [index, { afterMs }] of plan.entries()) {
        expect(back[index]).toBeGreaterThanOrEqual(afterMs);
        expect(back[index]).toBeLessThanOrEqual(afterMs + BROWSER_RECONNECT_MAX_MS);
      }
      expect(clients.every((one) => one.connected)).toBe(true);
    });
  }

  test('a tab the person opens meanwhile dials at once, and the waiting tab comes back with it', async () => {
    const { dials, dial } = answeringNode(time);
    const worker = sharedWorker(engineFor(time, dial));
    const waiting = openPage(time, { worker });
    await settle();
    dials[0]?.deliver(reconnectFrame(60_000, 'drain'));
    await time.play(10_000);
    expect(waiting.connected).toBe(false);
    const opened = openPage(time, { worker });
    await settle();
    expect(dials).toHaveLength(2);
    expect(opened.connected).toBe(true);
    await time.play(BROWSER_RECONNECT_MAX_MS);
    expect(waiting.connected).toBe(true);
    expect(dials).toHaveLength(2);
  });
});
