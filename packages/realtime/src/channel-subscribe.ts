// Server code hearing a channel's `events` frames on the bus the boot installed — the other half of
// `publishChannelEvent`. A process that serves no socket (an action holding a call open, a job)
// waits for an event another process published, on the same subject the `sync` node bridges.

import { assertCoded } from '@ultimat3/core';
import type { Channel } from './channel-decl';
import { channelSubject, channelTransport } from './channel-publish';
import type { JsonObject } from './json';
import { decode } from './sync-protocol';

/** An open listen: `unsubscribe()` (idempotent) or `using`. Nothing is delivered after either. */
export interface ChannelEventSubscription extends Disposable {
  unsubscribe(): void;
}

/**
 * Calls `handler` with each event published on `declared`'s topic for `params` — from this process
 * or, under NATS, any node — until the subscription is closed. Resolves once the bus holds the
 * subscription, so an event published after the await is heard: subscribe FIRST, then read the
 * state, then wait. At-most-once and never replayed, as the publish is: an event only says
 * "re-read", so a caller re-reads after one, and after its own deadline too.
 */
export async function subscribeChannelEvents<K extends string>(
  declared: Channel<K>,
  params: Readonly<Record<K, string>>,
  handler: (event: JsonObject) => void,
): Promise<ChannelEventSubscription> {
  assertCoded(
    declared.events,
    'X_CHANNEL_DECLARATION_INVALID',
    `channel("${declared.name}") declares no events, so nothing may listen for one on it`,
    `declare it with events: true: channel('${declared.name}', { …, events: true })`,
  );
  const topic = declared.topic(params);
  let open = true;
  const sub = await channelTransport().subscribe(channelSubject(topic), (payload) => {
    if (!open) return;
    const frame = decode(payload);
    if (frame.type === 'events' && frame.channel === topic) handler(frame.event);
  });
  const unsubscribe = (): void => {
    if (!open) return;
    open = false;
    sub.unsubscribe();
  };
  return { unsubscribe, [Symbol.dispose]: unsubscribe };
}

export interface NextChannelEventOptions {
  /**
   * How long to wait once the listen is open — opening it is not counted. `0` or less (or `NaN`)
   * answers `null` as soon as it is open, never an event that raced the open.
   */
  readonly timeoutMs: number;
  /** Aborting rejects with the signal's `reason`, like any other abortable wait — even mid-open. */
  readonly signal?: AbortSignal;
  /** Only an event this accepts settles the wait — a feed carries other records' events too. */
  readonly match?: (event: JsonObject) => boolean;
}

/**
 * The next event on `declared`'s topic for `params` that `match` accepts, or `null` when
 * `timeoutMs` passes first. The first outcome wins — an event, the deadline, an abort, a refused
 * open, a `match` that throws — and the listen is closed however the wait ends, a listen that
 * opens after it ended included. Read the state once more after it answers, either way: `null` is
 * not "nothing happened" (delivery is at-most-once), and an event is "re-read", never the state.
 */
export function nextChannelEvent<K extends string>(
  declared: Channel<K>,
  params: Readonly<Record<K, string>>,
  options: NextChannelEventOptions,
): Promise<JsonObject | null> {
  const { signal, match, timeoutMs } = options;
  return new Promise<JsonObject | null>((resolve, reject) => {
    let done = false;
    let sub: ChannelEventSubscription | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      sub?.unsubscribe();
      settle();
    };
    const onAbort = (): void => finish(() => reject(signal?.reason));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const heard = (event: JsonObject): void => {
      // A settled wait hears nothing more while its open finishes; a deadline of none answers
      // null, so nothing heard while opening counts.
      if (done || !(timeoutMs > 0)) return;
      let accepted: boolean;
      try {
        accepted = match === undefined || match(event);
      } catch (error) {
        finish(() => reject(error));
        return;
      }
      if (accepted) finish(() => resolve(event));
    };
    subscribeChannelEvents(declared, params, heard).then(
      (opened) => {
        if (done) {
          opened.unsubscribe();
          return;
        }
        sub = opened;
        if (timeoutMs > 0) timer = setTimeout(() => finish(() => resolve(null)), timeoutMs);
        else finish(() => resolve(null));
      },
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
