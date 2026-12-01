import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { allow } from '@ultimat3/policy';
import { channel } from './channel-decl';
import { installChannelTransport, publishChannelEvent, sendChannelEvent } from './channel-publish';
import { clearChannels } from './channel-registry';
import { nextChannelEvent, subscribeChannelEvents } from './channel-subscribe';
import { InProcessTransport } from './fanout';
import type { JsonObject } from './json';

const feed = channel('subfeed', {
  params: ['orgId'],
  catchUp: { name: 'subFeedRead' },
  events: true,
  policy: allow('public'),
});

const quiet = channel('subquiet', {
  params: ['orgId'],
  catchUp: { name: 'subQuietRead' },
  policy: allow('public'),
});

const installed: (() => void)[] = [];
const install = (bus: InProcessTransport): void => {
  installed.push(installChannelTransport(bus));
};

/**
 * A bus that counts the subscriptions opened and closed ON THE TRANSPORT — not the wrapper's own
 * flag — and, given a `gate`, holds each open until the test releases it.
 */
function countingBus(gate?: Promise<void>): {
  bus: InProcessTransport;
  counts: { subscribed: number; closed: number };
} {
  const bus = new InProcessTransport();
  const counts = { subscribed: 0, closed: 0 };
  const subscribe = bus.subscribe.bind(bus);
  bus.subscribe = async (subject, handler) => {
    counts.subscribed += 1;
    await gate;
    const sub = await subscribe(subject, handler);
    const unsubscribe = (): void => {
      counts.closed += 1;
      sub.unsubscribe();
    };
    return { subject, unsubscribe };
  };
  install(bus);
  return { bus, counts };
}

afterEach(() => {
  for (const release of installed.splice(0).reverse()) release();
});

afterAll(() => {
  clearChannels();
});

describe('subscribeChannelEvents', () => {
  test('hears every event published on its topic, and only its topic', async () => {
    install(new InProcessTransport());
    const heard: JsonObject[] = [];
    using _sub = await subscribeChannelEvents(feed, { orgId: 'o1' }, (event) => heard.push(event));
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
    await publishChannelEvent(feed, { orgId: 'o2' }, { n: 2 });
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 3 });
    expect(heard).toEqual([{ n: 1 }, { n: 3 }]);
  });

  test('listens on the bus installed when it was called — the one another process publishes on', async () => {
    const bus = new InProcessTransport();
    install(bus);
    const heard: JsonObject[] = [];
    const sub = await subscribeChannelEvents(feed, { orgId: 'o1' }, (event) => heard.push(event));
    // A publisher holding the same bus, not this module's slot: what another node's publish is.
    await sendChannelEvent(bus, feed.topic({ orgId: 'o1' }), { from: 'peer' });
    sub.unsubscribe();
    expect(heard).toEqual([{ from: 'peer' }]);
  });

  test('nothing is delivered after unsubscribe, and a second one closes nothing more', async () => {
    const { counts } = countingBus();
    const heard: JsonObject[] = [];
    const sub = await subscribeChannelEvents(feed, { orgId: 'o1' }, (event) => heard.push(event));
    sub.unsubscribe();
    sub.unsubscribe();
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
    expect(heard).toEqual([]);
    expect(counts).toEqual({ subscribed: 1, closed: 1 });
  });

  test('a scope ending disposes it, on the transport', async () => {
    const { counts } = countingBus();
    const heard: JsonObject[] = [];
    {
      using _sub = await subscribeChannelEvents(feed, { orgId: 'o1' }, (e) => heard.push(e));
    }
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
    expect(heard).toEqual([]);
    expect(counts).toEqual({ subscribed: 1, closed: 1 });
  });

  test('a channel declared without events refuses, as the publish does', async () => {
    await expect(
      subscribeChannelEvents(quiet, { orgId: 'o1' }, () => undefined),
    ).rejects.toMatchObject({ code: 'X_CHANNEL_DECLARATION_INVALID' });
  });

  test('a param that is no topic segment refuses before anything is subscribed', async () => {
    await expect(
      subscribeChannelEvents(feed, { orgId: 'o1.>' }, () => undefined),
    ).rejects.toMatchObject({ code: 'X_TOPIC_FORBIDDEN' });
  });
});

describe('nextChannelEvent', () => {
  test('answers the first event published after it was called', async () => {
    install(new InProcessTransport());
    const waiting = nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: 5_000 });
    // Published on a later turn, as another process's event arrives.
    queueMicrotask(() => void publishChannelEvent(feed, { orgId: 'o1' }, { kind: 'done' }));
    expect(await waiting).toEqual({ kind: 'done' });
  });

  test('skips what match refuses and answers what it accepts', async () => {
    install(new InProcessTransport());
    const waiting = nextChannelEvent(
      feed,
      { orgId: 'o1' },
      {
        timeoutMs: 5_000,
        match: (event) => event['id'] === 'op2',
      },
    );
    await Bun.sleep(0);
    await publishChannelEvent(feed, { orgId: 'o1' }, { id: 'op1' });
    await publishChannelEvent(feed, { orgId: 'o1' }, { id: 'op2' });
    expect(await waiting).toEqual({ id: 'op2' });
  });

  test('answers null at its deadline, and closes its listen', async () => {
    const { counts } = countingBus();
    expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: 10 })).toBeNull();
    expect(counts).toEqual({ subscribed: 1, closed: 1 });
  });

  test('a deadline of zero or less answers null once open, arming no timer', async () => {
    const { counts } = countingBus();
    const realSetTimeout = globalThis.setTimeout;
    let armed = 0;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      armed += 1;
      return realSetTimeout(fn, ms);
    }) as unknown as typeof setTimeout;
    try {
      expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: 0 })).toBeNull();
      expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: -5 })).toBeNull();
      expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: Number.NaN })).toBeNull();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(armed).toBe(0);
    expect(counts).toEqual({ subscribed: 3, closed: 3 });
  });

  test('an event heard while the bus is opening: a zero deadline still answers null', async () => {
    const bus = new InProcessTransport();
    const subscribe = bus.subscribe.bind(bus);
    // The open answers only after an event already reached the handler — a server delivering
    // before its flush returns.
    let closed = 0;
    bus.subscribe = async (subject, handler) => {
      const sub = await subscribe(subject, handler);
      await sendChannelEvent(bus, feed.topic({ orgId: 'o1' }), { early: true });
      const unsubscribe = (): void => {
        closed += 1;
        sub.unsubscribe();
      };
      return { subject, unsubscribe };
    };
    install(bus);
    expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: 0 })).toBeNull();
    // With a deadline the same early event wins, and the late open is closed behind it.
    expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: 5_000 })).toEqual({
      early: true,
    });
    // The wait answered inside the open; its close follows on the open's own answer.
    await Bun.sleep(0);
    expect(closed).toBe(2);
  });

  test('an event heard after an abort, while the open finishes, never reaches match', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bus = new InProcessTransport();
    const subscribe = bus.subscribe.bind(bus);
    let closed = 0;
    // Registered on the bus at once; only the answer to the open waits for the gate.
    bus.subscribe = async (subject, handler) => {
      const sub = await subscribe(subject, handler);
      await gate;
      const unsubscribe = (): void => {
        closed += 1;
        sub.unsubscribe();
      };
      return { subject, unsubscribe };
    };
    install(bus);
    let matched = 0;
    const controller = new AbortController();
    const reason = new DOMException('caller left', 'AbortError');
    const waiting = nextChannelEvent(
      feed,
      { orgId: 'o1' },
      {
        timeoutMs: 5_000,
        signal: controller.signal,
        match: () => {
          matched += 1;
          return true;
        },
      },
    );
    await Bun.sleep(0);
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    await sendChannelEvent(bus, feed.topic({ orgId: 'o1' }), { late: true });
    release();
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect({ matched, closed }).toEqual({ matched: 0, closed: 1 });
  });

  test('an abort rejects with the signal reason and closes the listen once', async () => {
    const { counts } = countingBus();
    const controller = new AbortController();
    const reason = new DOMException('caller left', 'AbortError');
    const waiting = nextChannelEvent(
      feed,
      { orgId: 'o1' },
      {
        timeoutMs: 5_000,
        signal: controller.signal,
      },
    );
    await Bun.sleep(0);
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(counts).toEqual({ subscribed: 1, closed: 1 });
  });

  test('an abort while the bus is still opening rejects at once, and closes the late listen', async () => {
    let release = (): void => undefined;
    const { counts } = countingBus(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const controller = new AbortController();
    const reason = new DOMException('caller left', 'AbortError');
    const waiting = nextChannelEvent(
      feed,
      { orgId: 'o1' },
      {
        timeoutMs: 5_000,
        signal: controller.signal,
      },
    );
    controller.abort(reason);
    // Rejected while the open is still held: the gate has not been released.
    await expect(waiting).rejects.toBe(reason);
    expect(counts).toEqual({ subscribed: 1, closed: 0 });
    release();
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(counts).toEqual({ subscribed: 1, closed: 1 });
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
  });

  test('a signal already aborted rejects before it subscribes', async () => {
    const { counts } = countingBus();
    const reason = new DOMException('gone', 'AbortError');
    await expect(
      nextChannelEvent(
        feed,
        { orgId: 'o1' },
        {
          timeoutMs: 5_000,
          signal: AbortSignal.abort(reason),
        },
      ),
    ).rejects.toBe(reason);
    expect(counts.subscribed).toBe(0);
  });

  test('a match that throws rejects the wait with its error and closes the listen', async () => {
    const { counts } = countingBus();
    const thrown = new TypeError('bad event');
    const waiting = nextChannelEvent(
      feed,
      { orgId: 'o1' },
      {
        timeoutMs: 5_000,
        match: () => {
          throw thrown;
        },
      },
    );
    await Bun.sleep(0);
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
    await expect(waiting).rejects.toBe(thrown);
    expect(counts).toEqual({ subscribed: 1, closed: 1 });
  });

  test('a refused open rejects the wait', async () => {
    await expect(
      nextChannelEvent(feed, { orgId: 'o1.>' }, { timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: 'X_TOPIC_FORBIDDEN' });
  });
});
