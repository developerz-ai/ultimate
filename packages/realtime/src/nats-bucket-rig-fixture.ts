// A node's NATS transport over the fake broker, for the tests of how long a key lasts there: every
// stream call the node makes is seen and may be answered for the server, and time is the test's.

import { afterAll, afterEach, spyOn } from 'bun:test';
import { frozenClock, logger } from '@ultimat3/core';
import type { Transport } from './fanout';
import type { NatsClient, NatsConnect, NatsMessage } from './nats-client';
import { FakeNatsBroker, fakeNatsConnect } from './nats-fake';
import { json } from './nats-fake-message';
import { NatsTransport } from './nats-transport';
import type { NatsTransportOptions } from './nats-transport-options';
import { turns } from './replicator-rig-fixture';
import type { Scheduler } from './thundering-herd';

const BUCKET = 'x_test';
export const STREAM = `KV_${BUCKET}`;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const NS = 1_000_000;

/** The stream as every release up to 33.4 made it. */
export const oldConfig = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: STREAM,
  subjects: [`$KV.${BUCKET}.>`],
  max_msgs_per_subject: 1,
  discard: 'new',
  allow_msg_ttl: true,
  max_age: MINUTE * NS,
  ...over,
});

export type OnAsk = (call: string) => NatsMessage | undefined | Promise<NatsMessage | undefined>;

function rigOver(open: Transport[]) {
  const clock = frozenClock(1_700_000_000_000);
  const broker = new FakeNatsBroker({ clock });
  /** Every JetStream stream call made through a transport's own client. */
  const asked: string[] = [];
  /** Runs as a stream call goes out, before the server has it. An answer is the server's own. */
  const hook: { onAsk: OnAsk } = { onAsk: () => undefined };
  const armed = new Set<{ readonly fire: () => void; readonly due: number }>();
  const scheduler: Scheduler = (fire, ms) => {
    const timer = { fire, due: clock.monotonic() + ms };
    armed.add(timer);
    return () => void armed.delete(timer);
  };
  /** Time passes: the clock's, and the timers that were due within it. */
  const wait = async (ms: number): Promise<void> => {
    clock.advance(ms);
    for (const timer of [...armed]) {
      if (timer.due > clock.monotonic() || !armed.delete(timer)) continue;
      timer.fire();
    }
    await turns(50);
  };
  const connect: NatsConnect = async (options) => {
    const client = await fakeNatsConnect(broker)(options);
    const request: NatsClient['request'] = async (subject, ...rest) => {
      const call = /^\$JS\.API\.STREAM\.(\w+)\./.exec(subject)?.[1];
      if (call !== undefined) {
        asked.push(call);
        const answer = await hook.onAsk(call);
        if (answer !== undefined) return answer;
      }
      return await client.request(subject, ...rest);
    };
    return new Proxy(client, {
      get: (target, key) => {
        if (key === 'request') return request;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  const bus = (options: Partial<NatsTransportOptions> = {}): NatsTransport => {
    const created = new NatsTransport({
      url: 'nats://bus.test:4222',
      bucket: BUCKET,
      app: 'shop',
      clock,
      connect,
      scheduler,
      onError: () => undefined,
      ...options,
    });
    open.push(created);
    return created;
  };
  const stream = (config: Record<string, unknown>, call = 'CREATE'): Promise<unknown> =>
    broker
      .client()
      .request(
        `$JS.API.STREAM.${call}.${STREAM}`,
        new TextEncoder().encode(JSON.stringify(config)),
      );
  /** The stream's age limit, as the server has it now. */
  const limitMs = (): number => Number(broker.streamConfig(STREAM)?.['max_age']) / NS;
  return { clock, broker, asked, hook, armed, wait, bus, stream, limitMs };
}

export type BucketRig = ReturnType<typeof rigOver>;

/** What a server with no meta leader says, for the seconds a rolling restart of it takes. */
export const busy = (): NatsMessage =>
  json('', {
    error: { code: 503, err_code: 10_008, description: 'JetStream system temporarily unavailable' },
  });

export const membersOf = async (bus: Transport): Promise<readonly string[]> =>
  (await bus.shared.entries('room')).map((entry) => entry.member);

/** The rigs of one test file. Called at its top level: it closes what a test opened, after each. */
export function bucketRigs() {
  const open: Transport[] = [];
  const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
  const info = spyOn(logger, 'info').mockImplementation(() => undefined);
  afterEach(async () => {
    for (const bus of open.splice(0)) await bus.close();
    warn.mockClear();
    info.mockClear();
  });
  afterAll(() => {
    warn.mockRestore();
    info.mockRestore();
  });
  return {
    open,
    rig: () => rigOver(open),
    /** The `cause` and `fix` of each line that said the server refused. */
    refusals: (): readonly Record<string, unknown>[] =>
      warn.mock.calls.flatMap(([line, fields]) =>
        line === 'nats bucket ends keys early' ? [fields ?? {}] : [],
      ),
    /** What each raise that went through said of itself. */
    raises: (): readonly Record<string, unknown>[] =>
      info.mock.calls.flatMap(([line, fields]) =>
        line === 'nats bucket age limit raised' ? [fields ?? {}] : [],
      ),
  };
}
