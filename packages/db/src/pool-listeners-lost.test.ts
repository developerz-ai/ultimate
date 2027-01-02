// A LISTEN session after the driver lost a connection, on a fake driver whose cue and notification the
// test sends: when the session is left to the driver, when it is dialled again, and in what order.
// On real servers: `client-failover-reads.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { Scheduler } from '@ultimat3/core';
import { dbUnavailable } from './errors';
import { PROOF_MS } from './listen-proof';
import { DRIVER_REDIAL_MS, END_MS, isIdleClose, poolListeners } from './pool-listeners';
import type { SqlFragment } from './sql';

interface Session {
  readonly channel: string;
  /** What the server sends on it. */
  readonly notify: (payload: string) => void;
  /** The driver established it again by itself. */
  readonly cue: () => void;
}

/** `send` makes the client able to prove a session: what it answers is the pool's. */
function rig(send?: (statement: SqlFragment) => Promise<unknown>) {
  /** What the driver's next `listen` and `unlisten` wait for: nothing, unless a test says so. */
  const waits: { listen?: Promise<void> | undefined; unlisten?: Promise<void> | undefined } = {};
  const events: string[] = [];
  const sessions: Session[] = [];
  const armed = new Map<() => void, number>();
  const schedule: Scheduler = (run, ms) => {
    armed.set(run, ms);
    return () => armed.delete(run);
  };
  const listeners = poolListeners(
    () => ({
      async listen(channel, notify, cue) {
        events.push(`listen ${channel}`);
        await waits.listen;
        sessions.push({ channel, notify, cue: () => cue?.() });
        cue?.();
        return {
          unlisten: async () => {
            events.push(`unlisten ${channel}`);
            await waits.unlisten;
          },
        };
      },
    }),
    schedule,
    send,
    // As the client does it: the next dial meets another pool, and every session moves there.
    () => {
      events.push('replace');
      waits.listen = undefined;
      waits.unlisten = undefined;
      listeners.move();
    },
  );
  /** The one timer that is armed, run; `undefined` when none is. */
  const fire = async (): Promise<number | undefined> => {
    const [next] = armed;
    if (next === undefined) return undefined;
    armed.delete(next[0]);
    next[0]();
    await Bun.sleep(0);
    return next[1];
  };
  return { listeners, events, sessions, waits, armed, fire };
}

describe('a lost connection', () => {
  test('a session that stays silent is dialled again, once every one of them has ended', async () => {
    const { listeners, events, fire } = rig();
    await listeners.listen('a', () => undefined);
    await listeners.listen('b', () => undefined);
    events.length = 0;
    listeners.lost();
    expect(events).toEqual([]);
    expect(await fire()).toBe(DRIVER_REDIAL_MS);
    // The driver dials another connection only when its last session has ended.
    expect(events).toEqual(['unlisten a', 'unlisten b', 'listen a', 'listen b']);
    // What it just dialled is no loss: nothing waits, so nothing is dialled for ever.
    expect(await fire()).toBeUndefined();
  });

  test('one the driver established again by itself is left alone', async () => {
    const { listeners, events, sessions, fire } = rig();
    await listeners.listen('a', () => undefined);
    listeners.lost();
    sessions[0]?.cue();
    await fire();
    expect(events).toEqual(['listen a']);
  });

  test('one that hears is alive: the connection that was lost was another', async () => {
    const { listeners, events, sessions, fire } = rig();
    const heard: string[] = [];
    await listeners.listen('a', (payload) => heard.push(payload));
    listeners.lost();
    sessions[0]?.notify('hello');
    await fire();
    expect(heard).toEqual(['hello']);
    expect(events).toEqual(['listen a']);
  });

  test('a quiet session that hears the client’s own notification is left as it is', async () => {
    let sent = 0;
    const { listeners, events, sessions, armed, fire } = rig(async () => {
      sent += 1;
      sessions[1]?.notify('');
    });
    await listeners.listen('a', () => expect.unreachable('nobody spoke on a channel of the app'));
    expect(events).toEqual(['listen a', `listen ${sessions[1]?.channel}`]);
    listeners.lost();
    expect(await fire()).toBe(DRIVER_REDIAL_MS - PROOF_MS);
    expect([sent, events.length, armed.size]).toEqual([1, 2, 0]);
  });

  test('sent and not heard is dead, within the same bound: every session is dialled again', async () => {
    const { listeners, events, sessions, fire } = rig(async () => undefined);
    await listeners.listen('a', () => undefined);
    const own = sessions[1]?.channel ?? '';
    events.length = 0;
    listeners.lost();
    const waited = [await fire(), await fire()];
    expect(waited).toEqual([DRIVER_REDIAL_MS - PROOF_MS, PROOF_MS]);
    expect(events).toEqual(['unlisten a', `unlisten ${own}`, 'listen a', `listen ${own}`]);
    expect(await fire()).toBeUndefined();
  });

  test('not sent is no verdict: it is asked again, and nothing is ended meanwhile', async () => {
    let down = true;
    const { listeners, events, sessions, fire } = rig(async () => {
      if (down) throw dbUnavailable('the pool has no connection');
      sessions[1]?.notify('');
    });
    await listeners.listen('a', () => undefined);
    listeners.lost();
    expect([await fire(), await fire()]).toEqual([DRIVER_REDIAL_MS - PROOF_MS, PROOF_MS]);
    down = false;
    expect(await fire()).toBe(DRIVER_REDIAL_MS - PROOF_MS);
    expect(await fire()).toBeUndefined();
    expect(events).toHaveLength(2);
  });

  test('a loss while it is asked is a new question, not the answer to it', async () => {
    let lose = true;
    const { listeners, events, sessions, fire } = rig(async () => {
      if (lose) listeners.lost();
      lose = false;
      sessions[1]?.notify('');
    });
    await listeners.listen('a', () => undefined);
    listeners.lost();
    await fire();
    expect(await fire()).toBe(DRIVER_REDIAL_MS - PROOF_MS);
    expect(await fire()).toBeUndefined();
    expect(events).toHaveLength(2);
  });

  test('the question is the NOTIFY command: a role may lack EXECUTE on pg_notify', async () => {
    const sent: SqlFragment[] = [];
    const { listeners, sessions, fire } = rig(async (statement) => {
      sent.push(statement);
      sessions[1]?.notify('');
    });
    await listeners.listen('a', () => undefined);
    listeners.lost();
    await fire();
    expect(sent.map(({ text, values }) => [text, values])).toEqual([
      [`NOTIFY ${sessions[1]?.channel}`, []],
    ]);
  });

  test('what others dial while the old sessions end is theirs: not dialled again, not dropped', async () => {
    const { listeners, events, waits, fire } = rig();
    const a = await listeners.listen('a', () => undefined);
    let cues = 0;
    const left = await listeners.listen(
      'left',
      () => undefined,
      () => {
        cues += 1;
      },
    );
    const ended = Promise.withResolvers<void>();
    waits.unlisten = ended.promise;
    listeners.lost();
    await fire();
    // The pool is replaced, one subscription ends and another begins before the old ones have ended.
    const leaving = left.unlisten();
    cues = 0;
    listeners.move();
    const b = await listeners.listen('b', () => undefined);
    waits.unlisten = undefined;
    ended.resolve();
    await leaving;
    await Bun.sleep(0);
    const dialled = events.filter((event) => event.startsWith('listen'));
    expect(dialled).toEqual(['listen a', 'listen left', 'listen a', 'listen b']);
    expect(cues).toBe(0);
    // Every session that was opened is ended by whoever holds it.
    await a.unlisten();
    await b.unlisten();
    expect(events.length).toBe(2 * dialled.length);
  });

  test('a first dial that lands while the old sessions end is ended, and one is left to its asker', async () => {
    const { listeners, events, sessions, waits, fire } = rig();
    await listeners.listen('a', () => undefined);
    const landing = Promise.withResolvers<void>();
    waits.listen = landing.promise;
    const heard: string[] = [];
    const asked = listeners.listen('b', (payload) => heard.push(payload));
    const ended = Promise.withResolvers<void>();
    waits.unlisten = ended.promise;
    listeners.lost();
    await fire();
    // `a` is being ended. The dial of `b` answers now, on the connection that is left.
    waits.listen = undefined;
    landing.resolve();
    const b = await asked;
    waits.unlisten = undefined;
    ended.resolve();
    await Bun.sleep(0);
    expect(events).toEqual([
      'listen a',
      'listen b',
      'unlisten a',
      'unlisten b',
      'listen a',
      'listen b',
    ]);
    sessions.at(-1)?.notify('once');
    expect(heard).toEqual(['once']);
    await b.unlisten();
    expect(events.filter((event) => event.endsWith(' b'))).toHaveLength(4);
  });

  test('sessions that do not end go with their pool, and are heard once if they come back', async () => {
    const { listeners, events, sessions, waits, fire } = rig();
    const heard: string[] = [];
    await listeners.listen('a', (payload) => heard.push(payload));
    // A dial under way is what keeps the driver on the connection that went silent.
    const silence = Promise.withResolvers<void>();
    waits.listen = silence.promise;
    waits.unlisten = silence.promise;
    const asked = listeners.listen('b', (payload) => heard.push(payload));
    listeners.lost();
    events.length = 0;
    expect(await fire()).toBe(DRIVER_REDIAL_MS);
    expect(events).toEqual(['unlisten a']);
    expect(await fire()).toBe(END_MS);
    expect(events).toEqual(['unlisten a', 'replace', 'listen a', 'listen b']);
    const [old, a, b] = sessions;
    // The peer is back: the dial of `b` lands there, and both sessions bring what they missed.
    silence.resolve();
    await asked;
    for (const session of [old, a, b, ...sessions.slice(3)]) session?.notify(session.channel);
    expect(heard).toEqual(['a', 'b']);
  });

  test('an answer about a closed client’s sessions ends none of its next', async () => {
    const { listeners, events, armed, fire } = rig(async () => undefined);
    await listeners.listen('a', () => undefined);
    listeners.lost();
    expect(await fire()).toBe(DRIVER_REDIAL_MS - PROOF_MS);
    listeners.drop();
    await listeners.listen('b', () => undefined);
    listeners.lost();
    events.length = 0;
    // What is left of the old question, and the new one's own wait.
    expect([...armed.values()]).toEqual([PROOF_MS, DRIVER_REDIAL_MS - PROOF_MS]);
    await fire();
    expect(events).toEqual([]);
    expect([...armed.values()]).toEqual([DRIVER_REDIAL_MS - PROOF_MS]);
  });

  test('nor does one about the sessions of a pool that was replaced: the new ones are asked', async () => {
    let sent = 0;
    const { listeners, events, sessions, fire } = rig(async () => {
      sent += 1;
      if (sent > 1) sessions.at(-1)?.notify('');
    });
    await listeners.listen('a', () => undefined);
    listeners.lost();
    await fire();
    listeners.move();
    await Bun.sleep(0);
    listeners.lost();
    events.length = 0;
    expect(await fire()).toBe(PROOF_MS);
    expect(await fire()).toBe(DRIVER_REDIAL_MS - PROOF_MS);
    expect(await fire()).toBeUndefined();
    expect([sent, events]).toEqual([2, []]);
  });

  test('who ends a subscription does not wait on a silent connection, and it is asked about', async () => {
    const { listeners, events, sessions, waits, fire } = rig(async () => {
      sessions[1]?.notify('');
    });
    const heard: string[] = [];
    const a = await listeners.listen('a', (payload) => heard.push(payload));
    await listeners.listen('b', () => undefined);
    waits.unlisten = Promise.withResolvers<void>().promise;
    const ended = a.unlisten();
    expect(await fire()).toBe(END_MS);
    await ended;
    sessions[0]?.notify('late');
    expect(heard).toEqual([]);
    expect(await fire()).toBe(DRIVER_REDIAL_MS - PROOF_MS);
    expect(events.at(-1)).toBe('unlisten a');
  });

  for (const isProven of [true, false]) {
    test(`the last subscription${isProven ? ' and the client’s own' : ''} did not end in time: the next one is dialled on another pool`, async () => {
      const { listeners, events, waits, armed, fire } = rig(
        isProven ? async () => undefined : undefined,
      );
      const a = await listeners.listen('a', () => undefined);
      waits.unlisten = Promise.withResolvers<void>().promise;
      const ended = a.unlisten();
      while ((await fire()) === END_MS && !events.includes('replace')) await Bun.sleep(0);
      await ended;
      expect(events.filter((event) => event === 'replace')).toHaveLength(1);
      // Nobody is left to ask about, and nothing of the old pool's is waited for.
      expect(armed.size).toBe(0);
      await listeners.listen('b', () => undefined);
      expect(events).toContain('replace');
      expect(events.indexOf('listen b')).toBeGreaterThan(events.indexOf('replace'));
    });
  }

  test('nor did it while another is being dialled on that connection: that one is dialled again', async () => {
    const { listeners, events, waits, fire } = rig();
    const a = await listeners.listen('a', () => undefined);
    const silence = Promise.withResolvers<void>();
    waits.listen = silence.promise;
    waits.unlisten = silence.promise;
    const b = listeners.listen('b', () => undefined);
    const ended = a.unlisten();
    expect(await fire()).toBe(END_MS);
    await ended;
    expect(events).toEqual(['listen a', 'listen b', 'unlisten a', 'replace', 'listen b']);
    silence.resolve();
    await b;
  });

  test('a pool replaced while the last one was ending is not replaced again', async () => {
    const { listeners, events, waits, fire } = rig();
    const a = await listeners.listen('a', () => undefined);
    const moving = await listeners.listen('moving', () => undefined);
    const silence = Promise.withResolvers<void>().promise;
    waits.unlisten = silence;
    const ended = a.unlisten();
    // Another pool is in force; the dial on it has yet to land, and the old session is still left.
    waits.listen = silence;
    listeners.move();
    const left = moving.unlisten();
    expect([await fire(), await fire()]).toEqual([END_MS, END_MS]);
    await Promise.all([ended, left]);
    expect(events).not.toContain('replace');
  });

  test('the last one ended by its caller while the silent sessions are being ended: replaced all the same', async () => {
    const { listeners, events, waits, fire } = rig();
    const a = await listeners.listen('a', () => undefined);
    waits.unlisten = Promise.withResolvers<void>().promise;
    listeners.lost();
    expect(await fire()).toBe(DRIVER_REDIAL_MS);
    const ended = a.unlisten();
    while ((await fire()) !== undefined) await Bun.sleep(0);
    await ended;
    expect(events).toEqual(['listen a', 'unlisten a', 'replace']);
  });

  test('a client closed while the last one was ending opens no other pool', async () => {
    const { listeners, events, waits, fire } = rig();
    const a = await listeners.listen('a', () => undefined);
    waits.unlisten = Promise.withResolvers<void>().promise;
    const ended = a.unlisten();
    listeners.drop();
    expect(await fire()).toBe(END_MS);
    await ended;
    expect(events).toEqual(['listen a', 'unlisten a']);
  });

  test('a first dial that a new pool overtook is proven all the same', async () => {
    const { listeners, events, sessions, waits, fire } = rig(async () => {
      sessions.at(-1)?.notify('');
    });
    const slow = Promise.withResolvers<void>();
    waits.listen = slow.promise;
    const first = listeners.listen('a', () => undefined);
    waits.listen = undefined;
    listeners.redial();
    slow.resolve();
    await first;
    await Bun.sleep(0);
    const own = sessions.at(-1)?.channel;
    expect(own).toStartWith('x_alive_');
    events.length = 0;
    listeners.lost();
    await fire();
    // Heard on the client's own channel, so nothing is ended or dialled.
    expect(events).toEqual([]);
  });

  test('the last subscription takes the client’s own channel with it, and no other does', async () => {
    const { listeners, events, sessions } = rig(async () => undefined);
    const a = await listeners.listen('a', () => undefined);
    const b = await listeners.listen('b', () => undefined);
    const own = sessions[1]?.channel ?? '';
    events.length = 0;
    await a.unlisten();
    expect(events).toEqual(['unlisten a']);
    await b.unlisten();
    expect(events).toEqual(['unlisten a', 'unlisten b', `unlisten ${own}`]);
  });

  test('nor does it outlive them when the one still being dialled is refused', async () => {
    const { listeners, events, sessions, waits } = rig(async () => undefined);
    const a = await listeners.listen('a', () => undefined);
    const own = sessions[1]?.channel ?? '';
    const dialling = Promise.withResolvers<void>();
    waits.listen = dialling.promise;
    const refused = listeners.listen('b', () => undefined).catch((error: unknown) => error);
    await a.unlisten();
    expect(events).not.toContain(`unlisten ${own}`);
    dialling.reject(dbUnavailable('refused'));
    expect(await refused).toBeUltimateError('X_DB_UNAVAILABLE');
    expect(events).toContain(`unlisten ${own}`);
  });

  test('many lost at once are one wait', async () => {
    const { listeners, armed } = rig();
    await listeners.listen('a', () => undefined);
    for (let n = 0; n < 20; n += 1) listeners.lost();
    expect(armed.size).toBe(1);
  });

  test('with nobody listening, or once the client is closed, there is nothing to wait for', async () => {
    const { listeners, armed } = rig();
    listeners.lost();
    expect(armed.size).toBe(0);
    const subscription = await listeners.listen('a', () => undefined);
    listeners.lost();
    listeners.drop();
    expect(armed.size).toBe(0);
    await subscription.unlisten();
    listeners.lost();
    expect(armed.size).toBe(0);
  });

  test('a connection closed for being idle was no session', () => {
    expect(isIdleClose(Object.assign(new Error('x'), { code: 'ERR_POSTGRES_IDLE_TIMEOUT' }))).toBe(
      true,
    );
    expect(
      isIdleClose(Object.assign(new Error('x'), { code: 'ERR_POSTGRES_CONNECTION_CLOSED' })),
    ).toBe(false);
    expect(isIdleClose(undefined)).toBe(false);
  });
});
