// How many distinct channel topics one caller holds on this node, across every socket it opens. The
// node's pool is made of distinct topics and was shared with a cap per socket only, so a couple of
// callers could take all of it. Who a caller is: `principalOf`, as for the live-query cap.

import { finiteOption } from '@ultimat3/core';
import { SubscriptionLimitError } from './errors';
import type { SyncSocket } from './socket';
import { principalOf } from './subscription-book';

/**
 * Twice what a signed-in actor's sixteen sockets can hold at 64 each, so no actor meets it before
 * its sockets do. A network with nobody signed in may open 128 sockets, 8,192 topics: this is what
 * keeps one, or four, from being the whole node (`DEFAULT_MAX_TOPICS_PER_NODE`, 10,000).
 */
export const DEFAULT_MAX_TOPICS_PER_ACTOR = 2_048;

/** The caller a socket's topics are counted under, remembered while it holds any. */
interface Counted {
  readonly principal: string;
  seats: number;
}

export class PrincipalTopics {
  readonly #max: number;
  /** caller -> its topics -> the seats it has on each. A topic on many sockets is one topic. */
  readonly #held = new Map<string, Map<string, number>>();
  /**
   * Remembered, not derived again: a re-auth replaces `socket.actor`, and a seat must be given back
   * to the caller that took it. It also means signing in on an open socket is no second budget.
   */
  readonly #counted = new WeakMap<SyncSocket, Counted>();

  constructor(max: number | undefined) {
    this.#max = finiteOption(
      'ChannelHub',
      'maxTopicsPerActor',
      max ?? DEFAULT_MAX_TOPICS_PER_ACTOR,
    );
  }

  /** Refuses a topic that is one more than the caller may hold. One it already holds is free. */
  assertRoom(socket: SyncSocket, topic: string): void {
    const principal = this.#counted.get(socket)?.principal ?? principalOf(socket);
    const topics = this.#held.get(principal);
    if (topics === undefined ? this.#max > 0 : topics.has(topic) || topics.size < this.#max) return;
    throw new SubscriptionLimitError({
      scope: 'actor',
      id: principal,
      limit: this.#max,
      knob: 'maxTopicsPerActor',
    });
  }

  /** One seat of `socket` on `topic`, counted before anything is awaited. */
  take(socket: SyncSocket, topic: string): void {
    const counted = this.#counted.get(socket) ?? { principal: principalOf(socket), seats: 0 };
    counted.seats += 1;
    this.#counted.set(socket, counted);
    const topics = this.#held.get(counted.principal) ?? new Map<string, number>();
    topics.set(topic, (topics.get(topic) ?? 0) + 1);
    this.#held.set(counted.principal, topics);
  }

  /** The seat given back, to the caller it was counted under. */
  give(socket: SyncSocket, topic: string): void {
    const counted = this.#counted.get(socket);
    const topics = counted === undefined ? undefined : this.#held.get(counted.principal);
    const seats = topics?.get(topic);
    if (counted === undefined || topics === undefined || seats === undefined) return;
    counted.seats -= 1;
    if (counted.seats === 0) this.#counted.delete(socket);
    if (seats > 1) topics.set(topic, seats - 1);
    else topics.delete(topic);
    if (topics.size === 0) this.#held.delete(counted.principal);
  }
}
