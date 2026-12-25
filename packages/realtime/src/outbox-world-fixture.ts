// What the outbox suites play: time, timers, tabs over one disk, and a server that keeps a key for a day
// as `@ultimat3/action` does. It counts what was SAVED, which is the one thing a queued write is about:
// once, or the person is told. A `-fixture.ts` file is excluded from the package tarball.

import { spyOn } from 'bun:test';
import { type LocalStore, memoryLocalStore } from './local-store-idb';
import type { RefusalKeeper } from './outbox-slot';
import { REPLAYED } from './outbox-verdict';
import { localOutbox, type OutboxEntry, type OutboxOptions, type PageOutbox } from './page-outbox';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
/** `DEFAULT_IDEMPOTENCY_WINDOW_MS`: past it the server runs a key as if it had never seen it. */
const KEY_MEMORY_MS = 24 * HOUR_MS;

export interface Post {
  readonly key: string;
  readonly at: number;
  readonly signal: AbortSignal | null;
}

export interface Tab {
  readonly outbox: PageOutbox & RefusalKeeper;
  /** Every warning's code, in order. */
  readonly warned: string[];
  /** Gone, as a browser takes a tab: no timer of its fires, and nothing it awaits comes back. */
  close(): void;
}

export const note = (key: string): OutboxEntry => ({ key, name: 'addNote', input: { text: key } });

/** What the network drops: a browser's `fetch` rejects with a bare `TypeError`. */
export const dropped = (): Promise<never> => Promise.reject(new TypeError('fetch failed'));
export const silent = (): Promise<never> => new Promise(() => undefined);

export const problem = (status: number, code: string, headers = {}): Response =>
  Response.json({ code, status, cause: `the server said ${code}`, fix: 'x' }, { status, headers });

export function outboxWorld() {
  let timers: { readonly at: number; readonly run: () => void; readonly tab: number }[] = [];
  const memory = new Map<string, number>();
  const local = memoryLocalStore();
  let tabs = 0;

  const world = {
    now: 1_800_000_000_000,
    local,
    posts: [] as Post[],
    /** Every row the server holds, by the key that wrote it: a key twice is a write made twice. */
    saved: [] as string[],
    /** What becomes of one POST. `commit` saves it, once per remembered key, and answers. */
    answer: (_key: string, commit: () => Response): Response | Promise<Response> => commit(),
    armed: () => timers.map((one) => one.at - world.now),

    async tab(over: Partial<OutboxOptions> = {}): Promise<Tab> {
      tabs += 1;
      const me = tabs;
      const warned: string[] = [];
      const outbox = localOutbox({
        local: over.local ?? alive(local, () => me),
        principal: () => 'u1',
        now: () => world.now,
        rng: () => 1,
        warn: (error) => warned.push(error.code),
        overlays: () => undefined,
        schedule: (run, ms) => {
          const timer = { at: world.now + ms, run, tab: me };
          timers.push(timer);
          return () => {
            timers = timers.filter((one) => one !== timer);
          };
        },
        ...over,
      }) as PageOutbox & RefusalKeeper;
      await outbox.ready;
      return {
        outbox,
        warned,
        close: () => {
          closed.add(me);
          timers = timers.filter((one) => one.tab !== me);
        },
      };
    },

    /** The lid is closed: the clock goes on, and no timer runs until it is opened. */
    asleep(ms: number): void {
      world.now += ms;
    },

    /** Time passes and nothing else happens: no write, no reconnect, no `online`. */
    async idle(ms: number): Promise<void> {
      const until = world.now + ms;
      await settle();
      for (;;) {
        const [next] = timers.filter((one) => one.at <= until).sort((a, b) => a.at - b.at);
        if (next === undefined) break;
        timers = timers.filter((one) => one !== next);
        world.now = Math.max(world.now, next.at);
        next.run();
        await settle();
      }
      world.now = until;
    },

    restore: (): void => fetching.mockRestore(),
  };

  const closed = new Set<number>();
  /** A closed tab's reads and writes never come back, as a page that is gone hears nothing. */
  function alive(store: LocalStore, me: () => number): LocalStore {
    const mine = me();
    const guard = <A extends unknown[], R>(work: (...args: A) => Promise<R>) => {
      return (...args: A): Promise<R> => (closed.has(mine) ? silent() : work(...args));
    };
    return {
      kind: store.kind,
      rows: guard((scope) => store.rows(scope)),
      write: guard((scope, puts, deletes) => store.write(scope, puts, deletes)),
      queue: guard((scope) => store.queue(scope)),
      writeQueue: guard((scope, change) => store.writeQueue(scope, change)),
      wipe: guard((scope) => store.wipe(scope)),
      wipeOthers: guard((keep) => store.wipeOthers(keep)),
    };
  }

  const fetching = spyOn(globalThis, 'fetch').mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const key = new Headers(init.headers).get('idempotency-key') ?? '';
    // No key: the outbox asking who answers here (`outbox-send.ts`), which is no write.
    if (key !== '') world.posts.push({ key, at: world.now, signal: init.signal ?? null });
    return world.answer(key, () => {
      if (key === '') return problem(422, 'X_BODY_INVALID');
      const since = memory.get(key);
      const known = since !== undefined && world.now - since < KEY_MEMORY_MS;
      if (!known) {
        memory.set(key, world.now);
        world.saved.push(key);
      }
      return Response.json({ ok: true }, { headers: { [REPLAYED]: known ? '1' : '0' } });
    });
  }) as unknown as typeof fetch);

  return world;
}

export type World = ReturnType<typeof outboxWorld>;

export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
