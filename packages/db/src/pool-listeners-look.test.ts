// A LISTEN session nobody said was lost: when it is asked about, what answers it, and that a client at
// rest asks nothing. On a fake driver and clock, then through the client, whose send paths say that it is
// used. On a connection that really went silent: `client-wedge.live.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import type { Scheduler } from '@ultimat3/core';
import { postgresClient } from './client';
import { LOOK_MS } from './listen-look';
import { PROOF_MS } from './listen-proof';
import { DRIVER_REDIAL_MS } from './pool-listeners';
import { listenersRig as rig } from './pool-listeners-fixture';
import { SWEEP_INTERVAL_MS } from './pool-sweep';
import { identifier, type SqlFragment, sql } from './sql';

/** From the look to the question, as after a loss the driver told of. */
const ASK_MS = DRIVER_REDIAL_MS - PROOF_MS;

describe('a look at sessions nobody said were lost', () => {
  /** One caller's session, and a pool that `carries` a notification to it or takes it to nobody. */
  const listening = async (carries: () => boolean = () => true) => {
    const sent: string[] = [];
    const played = rig(async ({ text }: SqlFragment) => {
      sent.push(text);
      if (carries()) played.sessions.findLast(({ channel }) => channel !== 'a')?.notify('');
    });
    const subscription = await played.listeners.listen('a', () => undefined);
    await Bun.sleep(0);
    played.events.length = 0;
    return { ...played, sent, subscription };
  };

  test('one a minute while the client is used, however much, and a session that hears stays', async () => {
    const { listeners, events, armed, sent, fire } = await listening();
    for (let minute = 1; minute <= 3; minute += 1) {
      for (let n = 0; n < 5; n += 1) listeners.used();
      expect([...armed.values()]).toEqual([LOOK_MS]);
      expect([await fire(), sent.length]).toEqual([LOOK_MS, minute - 1]);
      // What the client sent itself is no answer to the next look, or only every other one would ask.
      expect([await fire(), sent.length]).toEqual([ASK_MS, minute]);
    }
    expect([events, armed.size]).toEqual([[], 0]);
  });

  test('a client at rest has no timer and sends nothing', async () => {
    const { listeners, sent, armed, fire } = await listening();
    expect(armed.size).toBe(0);
    listeners.used();
    await fire();
    await fire();
    // Nothing since: no second look, whatever the time.
    expect([sent.length, armed.size]).toEqual([1, 0]);
  });

  test('one that does not hear is dialled again, with no word from the driver', async () => {
    const { listeners, events, sent, fire } = await listening(() => false);
    listeners.used();
    expect([await fire(), await fire(), await fire()]).toEqual([LOOK_MS, ASK_MS, PROOF_MS]);
    expect(sent).toHaveLength(1);
    expect(events.map((event) => event.split(' ')[0])).toEqual([
      'unlisten',
      'unlisten',
      'listen',
      'listen',
    ]);
  });

  test('a notification that came since the last look answers it, and only it', async () => {
    const { listeners, sessions, sent, armed, fire } = await listening();
    sessions[0]?.notify('hello');
    listeners.used();
    expect(await fire()).toBe(LOOK_MS);
    expect([sent.length, armed.size]).toEqual([0, 0]);
    listeners.used();
    expect([await fire(), await fire(), sent.length]).toEqual([LOOK_MS, ASK_MS, 1]);
  });

  test('a loss that is being judged already is not asked about twice', async () => {
    const { listeners, sessions, sent, armed, fire } = await listening(() => false);
    listeners.lost();
    listeners.used();
    // The question is out when the look falls due, and is answered after it.
    expect([await fire(), await fire()]).toEqual([ASK_MS, LOOK_MS]);
    sessions.findLast(({ channel }) => channel !== 'a')?.notify('');
    await Bun.sleep(0);
    expect([sent.length, armed.size]).toEqual([1, 0]);
  });

  test('a path that never carried one is dialled again twice, and looked at no more until it does', async () => {
    const { listeners, sessions, events, armed, fire } = await listening(() => false);
    for (const _ of [1, 2]) {
      listeners.used();
      while ((await fire()) !== undefined);
    }
    expect(events.filter((event) => event === 'listen a')).toHaveLength(2);
    listeners.used();
    expect(armed.size).toBe(0);
    sessions.findLast(({ channel }) => channel === 'a')?.notify('hello');
    listeners.used();
    expect([...armed.values()]).toEqual([LOOK_MS]);
  });

  test('it ends with the last subscription, with the client, and with the pool behind the sessions', async () => {
    for (const end of ['unlisten', 'drop', 'redial', 'move'] as const) {
      const { listeners, subscription, armed } = await listening();
      listeners.used();
      expect({ end, armed: armed.size }).toEqual({ end, armed: 1 });
      if (end === 'unlisten') await subscription.unlisten();
      else listeners[end]();
      await Bun.sleep(0);
      expect({ end, armed: armed.size }).toEqual({ end, armed: 0 });
      if (end === 'redial' || end === 'move') continue;
      listeners.used();
      expect({ end, armed: armed.size }).toEqual({ end, armed: 0 });
    }
  });

  test('with no way to ask there is no look, and none before a session stands', async () => {
    const mute = rig();
    await mute.listeners.listen('a', () => undefined);
    mute.listeners.used();
    expect(mute.armed.size).toBe(0);
    const early = rig(async () => undefined);
    early.listeners.used();
    expect(early.armed.size).toBe(0);
  });
});

describe('what the client counts as used', () => {
  const host = globalThis as unknown as { Bun: { SQL: unknown } };
  const realBunSql = host.Bun.SQL;
  afterEach(() => {
    host.Bun.SQL = realBunSql;
  });

  /** A client that listens, on a server that answers at once and carries no notification. */
  const listening = async (env: Readonly<Record<string, string>> = {}) => {
    const sent: string[] = [];
    const unsafe = async (text: string): Promise<unknown> => {
      sent.push(text);
      return [];
    };
    host.Bun.SQL = class {
      unsafe = unsafe;
      reserve = async () => ({ unsafe, release: () => undefined });
      close = async () => undefined;
      listen = async () => ({ unlisten: async () => undefined });
    };
    const armed = new Map<() => void, number>();
    const schedule: Scheduler = (run, ms) => {
      armed.set(run, ms);
      return () => armed.delete(run);
    };
    const client = postgresClient({
      url: 'postgres://app@127.0.0.1:5432/t',
      role: 'web',
      profile: { max: 8 },
      env,
      schedule,
    });
    await client.listen('a', () => undefined);
    /** The timers of `ms` that are armed. */
    const timers = (ms: number) => [...armed].filter(([, wait]) => wait === ms);
    const fire = async (ms: number): Promise<void> => {
      for (const [run] of timers(ms)) {
        armed.delete(run);
        run();
      }
      await Bun.sleep(0);
    };
    return { client, sent, armed, looks: () => timers(LOOK_MS).length, fire };
  };

  const one = sql`select 1`;
  for (const [what, use] of [
    ['a statement', (client) => client.query(one)],
    ['a ping', (client) => client.ping()],
    [
      'a statement on a pin',
      async (client) => {
        using pin = await client.reserve();
        await pin.execute(one);
      },
    ],
    [
      // The fake has no COPY to stream into: it is the send that counts, not what came of it.
      'a copy',
      (client) =>
        client.copyIn(sql`copy ${identifier('t')} (${identifier('a')}) from stdin`, [[1]]),
    ],
    [
      'a framed read',
      async (client) => {
        expect(client.keepForFramedReads()).toBe(true);
        await Bun.sleep(0);
        await client.readFramed({}, one, async () => []);
      },
    ],
  ] as const satisfies readonly (readonly [
    string,
    (client: ReturnType<typeof postgresClient>) => Promise<unknown>,
  ])[]) {
    test(`${what} does, and close() leaves no timer`, async () => {
      const { client, armed, looks } = await listening();
      expect(looks()).toBe(0);
      await use(client).catch(() => undefined);
      expect(looks()).toBe(1);
      await client.close();
      // The sweep's tick is armed while a statement is out, and disarms itself.
      expect([...armed.values()].filter((ms) => ms !== SWEEP_INTERVAL_MS)).toEqual([]);
    });
  }

  test('its own question does not, so one statement is one look', async () => {
    const { client, sent, looks, fire } = await listening();
    await client.query(one);
    await fire(LOOK_MS);
    await fire(ASK_MS);
    expect(sent).toEqual(['select 1', expect.stringMatching(/^NOTIFY x_alive_[0-9a-f]{32}$/)]);
    expect(looks()).toBe(0);
  });

  test('behind a transaction pooler nothing does: no notification arrives there', async () => {
    const { client, looks } = await listening({ DATABASE_POOLER: 'transaction' });
    await client.query(one);
    expect(looks()).toBe(0);
  });
});
