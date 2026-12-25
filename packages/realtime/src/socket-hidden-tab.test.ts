// A tab nobody looks at. A browser runs its timers once a minute, or stops the page whole, and the
// engine took a port silent for three beats for a closed tab: a hidden tab lost its live rows and its
// channel events for good, and coming back to it meant up to 20 s on a port nobody read.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { LiveClient } from './client';
import { REAP_AFTER_BEATS, type SocketEngine } from './socket-engine';
import {
  answeringNode,
  engineFor,
  openPage,
  PlayedTime,
  settle,
  sharedWorker,
  type Tab,
} from './socket-stack-fixture';
import type { Frame } from './sync-protocol';
import { BROWSER_RECONNECT_MAX_MS } from './thundering-herd';

const MINUTE_MS = 60_000;
const BEAT_MS = 10_000;

let time: PlayedTime;
let node: ReturnType<typeof answeringNode>;
let engine: SocketEngine;
let front: LiveClient;
let back: LiveClient;
let tab: Tab;

/** A tab in front, which keeps the worker alive, and one that goes behind it holding a live read. */
beforeEach(async () => {
  time = new PlayedTime();
  node = answeringNode(time);
  engine = engineFor(time, node.dial);
  const worker = sharedWorker(engine);
  front = openPage(time, { worker });
  tab = { state: 'visible' };
  back = openPage(time, { worker }, tab);
  back.subscribeLive({ name: 'liveFeed' }, {});
  await time.play(MINUTE_MS);
});

const asks = (op: 'add' | 'drop'): readonly Frame[] =>
  node.dials.flatMap((one) =>
    one.got.filter((frame) => frame.type === 'subscribe' && frame.op === op),
  );

describe('a hidden tab', () => {
  test('stays connected, on the subscription it had', async () => {
    let lost = 0;
    back.onStatus(() => {
      if (!back.connected) lost += 1;
    });
    tab.state = 'hidden';
    await time.play(10 * MINUTE_MS);
    expect(back.connected).toBe(true);
    expect(lost).toBe(0);
    expect([asks('add').length, asks('drop').length]).toEqual([1, 0]);
  });

  test('over an engine in its own page (no SharedWorker), too', async () => {
    const alone: Tab = { state: 'visible' };
    const { dials, dial } = answeringNode(time);
    const client = openPage(time, { engine: () => engineFor(time, dial, alone) }, alone);
    await time.play(MINUTE_MS);
    alone.state = 'hidden';
    await time.play(10 * MINUTE_MS);
    expect(client.connected).toBe(true);
    expect(dials).toHaveLength(1);
  });
});

describe('a tab the browser stopped', () => {
  test('is let go of, and is live again at once when the person comes back', async () => {
    // A stopped page reads no message either: what it was sent waits for it.
    const waiting: MessageEvent[] = [];
    const ports = stoppable(() => tab.state === 'frozen', waiting);
    const stopped = openPage(time, { worker: ports.wrap(sharedWorker(engine)) }, tab);
    await time.play(MINUTE_MS);
    expect(engine.ports).toBe(3);
    tab.state = 'frozen';
    await time.play((REAP_AFTER_BEATS + 2) * BEAT_MS);
    expect(engine.ports).toBeLessThan(3);
    await time.play(10 * MINUTE_MS);
    tab.state = 'visible';
    ports.resume();
    await settle();
    await time.play(BROWSER_RECONNECT_MAX_MS);
    expect(stopped.connected).toBe(true);
    expect(front.connected).toBe(true);
  });

  test('a laptop that slept whole: nobody is let go of', async () => {
    // Both clocks jump, and the engine's timer may well be the first to run.
    tab.state = 'frozen';
    time.sleep(8 * 60 * MINUTE_MS);
    tab.state = 'visible';
    await time.play(MINUTE_MS);
    expect(engine.ports).toBe(2);
    expect([front.connected, back.connected]).toEqual([true, true]);
    expect(asks('add')).toHaveLength(1);
  });
});

/** A `SharedWorker` whose page reads nothing while `stopped()`, and reads it all on `resume`. */
function stoppable(stopped: () => boolean, waiting: MessageEvent[]) {
  const handlers = new Map<MessageEvent, (event: MessageEvent) => void>();
  return {
    wrap: (Worker: ReturnType<typeof sharedWorker>): ReturnType<typeof sharedWorker> =>
      class {
        readonly port: MessagePort;
        constructor(url: string, options: { name: string }) {
          const { port } = new Worker(url, options);
          this.port = new Proxy(port, {
            get: (on, name) => {
              const value: unknown = Reflect.get(on, name, on);
              return typeof value === 'function' ? value.bind(on) : value;
            },
            set: (on, name, value) => {
              if (name !== 'onmessage' || typeof value !== 'function') {
                return Reflect.set(on, name, value, on);
              }
              const read = value as (event: MessageEvent) => void;
              on.onmessage = (event) => {
                if (!stopped()) return read(event);
                waiting.push(event);
                handlers.set(event, read);
              };
              return true;
            },
          });
        }
      },
    resume: () => {
      for (const event of waiting.splice(0)) handlers.get(event)?.(event);
    },
  };
}
