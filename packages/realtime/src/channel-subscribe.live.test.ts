// The listening half across two PROCESSES and a real nats-server: this process holds only the bus
// the boot installed (what an action waiting on an operation holds), the publisher is a child
// process with nothing but its own bus (a worker). No hub and no socket on either side.
//
// Skips unless a JetStream-enabled server is configured:
//
//   TEST_NATS_URL=nats://localhost:4222 bun test ./packages/realtime/src/channel-subscribe.live.test.ts

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { installChannelTransport } from './channel-publish';
import { declareLiveFeed, LIVE_FEED_BUCKET } from './channel-publish-child-fixture';
import { clearChannels } from './channel-registry';
import { nextChannelEvent, subscribeChannelEvents } from './channel-subscribe';
import type { JsonObject } from './json';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];

/** The preload freezes the clock, so waiting is counted in polls rather than in elapsed time. */
const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: a real nats-server delivers the frame on its own time, not this process's
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

const started: NatsTransport[] = [];
const releases: (() => void)[] = [];

/** A connected bus installed as the boot installs it; `held` settles once the server holds a SUB. */
async function boot(): Promise<{ held: Promise<void> }> {
  const transport = new NatsTransport({ url: url ?? '', bucket: LIVE_FEED_BUCKET });
  started.push(transport);
  await transport.connect();
  let onHeld = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    onHeld = resolve;
  });
  const subscribe = transport.subscribe.bind(transport);
  transport.subscribe = async (subject, handler) => {
    const sub = await subscribe(subject, handler);
    onHeld();
    return sub;
  };
  releases.push(installChannelTransport(transport));
  return { held };
}

/** The child of `channel-publish.live.test.ts`: publishes one event on its own bus and exits. */
async function publishFromChild(orgId: string): Promise<number> {
  const child = Bun.spawn(
    ['bun', `${import.meta.dir}/channel-publish-child-fixture.ts`, url ?? '', orgId],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const code = await child.exited;
  expect({ code, stderr: await new Response(child.stderr).text() }).toEqual({
    code: 0,
    stderr: '',
  });
  expect(child.pid).not.toBe(process.pid);
  return child.pid;
}

afterEach(() => {
  for (const release of releases.splice(0).reverse()) release();
});

afterAll(async () => {
  for (const created of started) await created.close();
  clearChannels();
});

describe.skipIf(url === undefined)('channel events heard in another process', () => {
  const feed = declareLiveFeed();

  test('subscribeChannelEvents hears a publish from a process holding only the bus', async () => {
    await boot();
    // Unique per run: the server is shared, and another run's event must not satisfy this one.
    const orgId = `org-${crypto.randomUUID()}`;
    const heard: JsonObject[] = [];
    const strangers: JsonObject[] = [];
    using _sub = await subscribeChannelEvents(feed, { orgId }, (event) => heard.push(event));
    using _other = await subscribeChannelEvents(feed, { orgId: `${orgId}-other` }, (event) =>
      strangers.push(event),
    );
    const pid = await publishFromChild(orgId);
    await waitFor(() => heard.length > 0);
    expect(heard).toEqual([{ kind: 'delivered', pid }]);
    expect(strangers).toEqual([]);
  });

  test('nextChannelEvent answers the event another process published before its deadline', async () => {
    const { held } = await boot();
    const orgId = `org-${crypto.randomUUID()}`;
    const waiting = nextChannelEvent(feed, { orgId }, { timeoutMs: 10_000 });
    await held;
    const pid = await publishFromChild(orgId);
    expect(await waiting).toEqual({ kind: 'delivered', pid });
  });
});
