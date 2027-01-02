// `poolListeners` on a driver and a clock the test plays: what was dialled and ended, in order, and every
// timer that is armed. For the sessions nobody hears from: `pool-listeners-{lost,look}.test.ts`.

import type { Scheduler } from '@ultimat3/core';
import { poolListeners } from './pool-listeners';
import type { SqlFragment } from './sql';

interface Session {
  readonly channel: string;
  /** What the server sends on it. */
  readonly notify: (payload: string) => void;
  /** The driver established it again by itself. */
  readonly cue: () => void;
}

/** `send` makes the client able to prove a session: what it answers is the pool's. */
export function listenersRig(send?: (statement: SqlFragment) => Promise<unknown>) {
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
