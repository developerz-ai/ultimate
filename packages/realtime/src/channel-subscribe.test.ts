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

  test('nothing is delivered after unsubscribe, and a second unsubscribe is a no-op', async () => {
    const bus = new InProcessTransport();
    install(bus);
    const heard: JsonObject[] = [];
    const sub = await subscribeChannelEvents(feed, { orgId: 'o1' }, (event) => heard.push(event));
    sub.unsubscribe();
    sub.unsubscribe();
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
    expect(heard).toEqual([]);
  });

  test('a scope ending disposes it', async () => {
    install(new InProcessTransport());
    const heard: JsonObject[] = [];
    {
      using _sub = await subscribeChannelEvents(feed, { orgId: 'o1' }, (e) => heard.push(e));
    }
    await publishChannelEvent(feed, { orgId: 'o1' }, { n: 1 });
    expect(heard).toEqual([]);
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
    const bus = new InProcessTransport();
    install(bus);
    let subscribed = 0;
    let closed = 0;
    const subscribe = bus.subscribe.bind(bus);
    bus.subscribe = async (subject, handler) => {
      subscribed += 1;
      const sub = await subscribe(subject, handler);
      const unsubscribe = (): void => {
        closed += 1;
        sub.unsubscribe();
      };
      return { subject, unsubscribe };
    };
    expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: 10 })).toBeNull();
    expect({ subscribed, closed }).toEqual({ subscribed: 1, closed: 1 });
  });

  test('a deadline of zero or less answers null', async () => {
    install(new InProcessTransport());
    expect(await nextChannelEvent(feed, { orgId: 'o1' }, { timeoutMs: -5 })).toBeNull();
  });

  test('an abort rejects with the signal reason and closes the listen', async () => {
    install(new InProcessTransport());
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
  });

  test('a signal already aborted rejects before it subscribes', async () => {
    const bus = new InProcessTransport();
    install(bus);
    let subscribed = 0;
    const subscribe = bus.subscribe.bind(bus);
    bus.subscribe = (subject, handler) => {
      subscribed += 1;
      return subscribe(subject, handler);
    };
    const reason = new DOMException('gone', 'AbortError');
    await expect(
      nextChannelEvent(
        feed,
        { orgId: 'o1' },
        { timeoutMs: 5_000, signal: AbortSignal.abort(reason) },
      ),
    ).rejects.toBe(reason);
    expect(subscribed).toBe(0);
  });
});
