// The page's whole socket stack under played time: a client, its host with the deadline on `open`, the
// engine behind a real `MessagePort`, and a node that answers. What a test turns is the clock, and what
// a browser does to one tab's timers.

import type { Clock } from '@ultimat3/core';
import { LiveClient } from './client';
import type { ClientSocket } from './client-contract';
import { DEFAULT_HEARTBEAT_MS } from './client-heartbeat';
import { SocketEngine } from './socket-engine';
import { openHost, rehosting, type SharedWorkerLike } from './socket-host';
import { messagePort } from './socket-port';
import { decode, encode, type Frame, PROTOCOL_VERSION } from './sync-protocol';
import type { Scheduler } from './thundering-herd';

/** How a browser runs one tab's timers: on time, once a minute (a hidden tab), or not at all. */
export type TabState = 'visible' | 'hidden' | 'frozen';

interface Timer {
  readonly at: number;
  readonly run: () => void;
  readonly tab: Tab | undefined;
}

/** One tab. `state` is the browser's doing, and says nothing to the page. */
export interface Tab {
  state: TabState;
}

const MINUTE_MS = 60_000;

/** Messages between a page and its engine are real port messages: a turn each way. */
export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

export class PlayedTime {
  #now = 1_000_000_020_000;
  #timers: Timer[] = [];

  readonly clock: Clock = { now: () => new Date(this.#now), monotonic: () => this.#now };

  get now(): number {
    return this.#now;
  }

  /** Timers of `tab`, or of nobody's: a worker's, which no browser holds back. */
  schedule(tab?: Tab): Scheduler {
    return (run, ms) => {
      const timer = { at: this.#now + ms, run, tab };
      this.#timers.push(timer);
      return () => {
        this.#timers = this.#timers.filter((one) => one !== timer);
      };
    };
  }

  /** The machine is suspended: every clock jumps, and no timer has run. */
  sleep(ms: number): void {
    this.#now += ms;
  }

  async play(ms: number): Promise<void> {
    const until = this.#now + ms;
    await settle();
    for (;;) {
      const [next] = this.#timers
        .filter((one) => dueAt(one) <= until)
        .sort((a, b) => dueAt(a) - dueAt(b));
      if (next === undefined) break;
      this.#timers = this.#timers.filter((one) => one !== next);
      this.#now = Math.max(this.#now, dueAt(next));
      next.run();
      await settle();
    }
    this.#now = until;
  }
}

function dueAt({ at, tab }: Timer): number {
  if (tab?.state === 'frozen') return Number.POSITIVE_INFINITY;
  return tab?.state === 'hidden' ? Math.ceil(at / MINUTE_MS) * MINUTE_MS : at;
}

/**
 * The node's side of every dial: it opens at once, and answers a `hello` with its own, and with the
 * word that a newer build is out when the page's is not `serves()`.
 */
export function answeringNode(time: PlayedTime, serves: () => string = () => 'b1') {
  const dials: { readonly at: number; readonly got: Frame[]; deliver(frame: Frame): void }[] = [];
  const dial = (): ClientSocket => {
    let message: (data: string) => void = () => undefined;
    const deliver = (frame: Frame): void => message(encode(frame));
    const got: Frame[] = [];
    dials.push({ at: time.now, got, deliver });
    return {
      send: (data) => {
        const frame = decode(data);
        got.push(frame);
        if (frame.type !== 'hello') return;
        const v = PROTOCOL_VERSION;
        const buildId = serves();
        queueMicrotask(() =>
          deliver({ type: 'hello', v, buildId, sessionId: null, actorId: null }),
        );
        if (frame.buildId === buildId) return;
        queueMicrotask(() => deliver({ type: 'update-available', v, buildId }));
      },
      close: () => undefined,
      onOpen: (handler) => queueMicrotask(handler),
      onMessage: (handler) => {
        message = handler;
      },
      onClose: () => undefined,
    };
  };
  return { dials, dial };
}

/** A SharedWorker in this process: one engine, however many pages construct it. */
export function sharedWorker(engine: SocketEngine): SharedWorkerLike {
  return class {
    readonly port: MessagePort;
    constructor() {
      const channel = new MessageChannel();
      engine.attach(messagePort(channel.port1));
      this.port = channel.port2;
    }
  };
}

export function engineFor(time: PlayedTime, dial: () => ClientSocket, tab?: Tab): SocketEngine {
  const scheduler = time.schedule(tab);
  return new SocketEngine({ dial, scheduler, clock: time.clock, rng: () => 1 });
}

/** What hosts a page's engine: a worker, or the page itself, which is also what a lost worker leaves. */
export interface Hosting {
  readonly worker?: SharedWorkerLike;
  readonly engine?: () => SocketEngine;
  readonly workerUrl?: string;
}

/** One page, built as `page-socket.ts` builds it. */
export function openPage(time: PlayedTime, host: Hosting, tab?: Tab): LiveClient {
  const schedule = time.schedule(tab);
  const over = {
    scope: null,
    workerUrl: host.worker === undefined ? undefined : (host.workerUrl ?? '/w.js'),
    sharedWorker: host.worker,
    ...(host.engine === undefined ? {} : { inPageEngine: host.engine }),
  };
  const hosting = rehosting(() => openHost(over), {
    openTimeoutMs: 2 * DEFAULT_HEARTBEAT_MS,
    schedule,
  });
  const target = { url: 'ws://node.test/_x/sync', buildId: 'b1' };
  const client = new LiveClient({
    connect: () => hosting.socket(target),
    buildId: 'b1',
    scheduler: schedule,
    clock: time.clock,
    rng: () => 1,
    catchUp: async () => undefined,
  });
  client.connect();
  return client;
}
