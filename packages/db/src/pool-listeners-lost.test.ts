// A LISTEN session after the driver lost a connection, on a fake driver whose cue and notification the
// test sends: when the session is left to the driver, when it is dialled again, and in what order.
// On real servers: `client-failover-reads.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { Scheduler } from '@ultimat3/core';
import { DRIVER_REDIAL_MS, isIdleClose, poolListeners } from './pool-listeners';

interface Session {
  readonly channel: string;
  /** What the server sends on it. */
  readonly notify: (payload: string) => void;
  /** The driver established it again by itself. */
  readonly cue: () => void;
}

function rig() {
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
        sessions.push({ channel, notify, cue: () => cue?.() });
        cue?.();
        return {
          unlisten: async () => {
            events.push(`unlisten ${channel}`);
          },
        };
      },
    }),
    schedule,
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
  return { listeners, events, sessions, armed, fire };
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
