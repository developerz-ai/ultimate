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
  /** How long to wait, from the call. `0` or less answers `null` once the listen is open. */
  readonly timeoutMs: number;
  /** Aborting rejects with the signal's `reason`, like any other abortable wait. */
  readonly signal?: AbortSignal;
  /** Only an event this accepts settles the wait — a feed carries other records' events too. */
  readonly match?: (event: JsonObject) => boolean;
}

/**
 * The next event on `declared`'s topic for `params` that `match` accepts, or `null` when
 * `timeoutMs` passes first. The listen opens before the clock starts and is closed however the
 * wait ends. Read the state once more after it answers, either way: `null` is not "nothing
 * happened" (delivery is at-most-once), and an event is "re-read", never the state itself.
 */
export async function nextChannelEvent<K extends string>(
  declared: Channel<K>,
  params: Readonly<Record<K, string>>,
  options: NextChannelEventOptions,
): Promise<JsonObject | null> {
  const { signal, match } = options;
  signal?.throwIfAborted();
  let settle: (event: JsonObject | null) => void = () => undefined;
  const settled = new Promise<JsonObject | null>((resolve) => {
    settle = resolve;
  });
  const sub = await subscribeChannelEvents(declared, params, (event) => {
    if (match === undefined || match(event)) settle(event);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal?.reason);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    timer = setTimeout(() => settle(null), Math.max(0, options.timeoutMs));
    return await Promise.race([settled, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    sub.unsubscribe();
  }
}
