// Every topic's transport bridge into this node: opened once however many sockets hold the topic,
// refcounted across them, bounded per node and per caller, and closed when the last one lets go.

import { finiteOption } from '@ultimat3/core';
import type { Topic } from './channel-decl';
import { PrincipalTopics } from './channel-principal-topics';
import { channelSubject } from './channel-publish';
import { SubscriptionLimitError, TransportUnavailableError } from './errors';
import type { Transport, TransportSubscription } from './fanout';
import type { SyncSocket } from './socket';

/** Distinct topics one node bridges before `X_SUBSCRIPTION_LIMIT`. */
export const DEFAULT_MAX_TOPICS_PER_NODE = 10_000;

/**
 * One topic's fanout into this node. `sub` is the transport subscription as a PROMISE, published
 * into the table before it is awaited: looked up before the await and written after it, two sockets
 * reaching one topic at once opened two transport subscriptions — the second replacing the first in
 * the table, and the first then unreachable by `#release`, by a socket dying, by `close()` or by
 * anything else, delivering every message on that topic a second time for the life of the process.
 *
 * `null` means the slot is taken and nothing is open yet: the node cap is decided before the guard
 * runs, so the reservation has to exist before there is anything to reserve it with.
 */
export interface Bridge {
  sub: Promise<TransportSubscription> | null;
  refs: number;
}

/**
 * A bridge released while its subscription is still opening still has to be closed — the transport
 * hands the handle back after the caller has gone, and dropping the promise would leave a live
 * subscription this node can no longer name. An open that failed has nothing to unsubscribe and its
 * rejection was already answered to the subscriber that caused it.
 */
function unsubscribeWhenOpen(bridge: Bridge): void {
  void bridge.sub?.then(
    (sub) => {
      sub.unsubscribe();
    },
    () => undefined,
  );
}

export interface TopicBridgesInit {
  readonly transport: Transport;
  readonly maxTopicsPerNode: number | undefined;
  readonly maxTopicsPerActor: number | undefined;
  /** A payload arrived for a topic this node holds. */
  readonly deliver: (
    name: Topic,
    payload: Parameters<Parameters<Transport['subscribe']>[1]>[0],
  ) => void;
  /** The last local member of a topic let go of it. */
  readonly closed: (name: Topic) => void;
}

export class TopicBridges {
  readonly #init: TopicBridgesInit;
  readonly #bridges = new Map<string, Bridge>();
  readonly #principals: PrincipalTopics;
  readonly #max: number;
  /** Set by `close()`. Read by `open`, which is the only thing that can reach a late subscription. */
  #closed = false;

  constructor(init: TopicBridgesInit) {
    this.#init = init;
    this.#principals = new PrincipalTopics(init.maxTopicsPerActor);
    this.#max = finiteOption(
      'ChannelHub',
      'maxTopicsPerNode',
      init.maxTopicsPerNode ?? DEFAULT_MAX_TOPICS_PER_NODE,
    );
  }

  /** Distinct topics bridged — one live transport subscription each. */
  get size(): number {
    return this.#bridges.size;
  }

  /**
   * The node's slot for this topic, taken synchronously: the caller's room first, then the node's.
   * One bridge per topic per node, refcounted across sockets — and the refcount includes the
   * subscribes still deciding, so the count each cap reads is the count that will exist.
   */
  reserve(socket: SyncSocket, name: Topic): Bridge {
    this.#principals.assertRoom(socket, name);
    const bridge = this.#slot(name);
    this.#principals.take(socket, name);
    return bridge;
  }

  #slot(name: Topic): Bridge {
    const existing = this.#bridges.get(name);
    if (existing) {
      existing.refs += 1;
      return existing;
    }
    if (this.#bridges.size >= this.#max) {
      throw new SubscriptionLimitError({
        scope: 'node',
        id: 'topics',
        limit: this.#max,
        knob: 'maxTopicsPerNode',
      });
    }
    const created: Bridge = { sub: null, refs: 1 };
    this.#bridges.set(name, created);
    return created;
  }

  /** Opens the reserved bridge once, and shares the in-flight open with everyone else waiting. */
  async open(name: Topic, bridge: Bridge): Promise<void> {
    // Published into the bridge before it is awaited: that is what makes a second subscriber join
    // this open instead of starting a second one the table can never reach again.
    bridge.sub ??= this.#init.transport.subscribe(channelSubject(name), (payload) => {
      this.#init.deliver(name, payload);
    });
    const opening = bridge.sub;
    try {
      await opening;
    } catch (error) {
      // Forgotten once answered: kept, it refused every later subscriber while any seat held it.
      if (bridge.sub === opening) bridge.sub = null;
      throw error;
    }
    // The hub shut down while the transport was answering. `close()` either never saw this bridge
    // or saw it with nothing to close, so this is the last reference to the subscription: it closes
    // here or never. The entry goes with it, so a second post-close subscribe opens and closes its
    // own rather than double-unsubscribing this one's handle.
    if (this.#closed) {
      unsubscribeWhenOpen(bridge);
      if (this.#bridges.get(name) === bridge) this.#bridges.delete(name);
      // RAISED, not returned. Returning let `subscribe` fall through to `joinTopic`, so the socket
      // became a member of a topic nothing on this node is bridged to: silent for the life of the
      // connection, with no error on either side and nothing telling the client to redial. The
      // same refusal the transport itself answers when it is gone, because from the client's side
      // that is what happened — this node's bus for that topic is closed.
      throw new TransportUnavailableError({
        transport: 'channel',
        reason: `the hub closed while "${name}" was opening`,
        // The reader is a browser websocket client, which cannot run a CLI — so pure command
        // advice would be worse than prose here. The shape that satisfies axiom 4 anyway is
        // `http/src/error-map.ts`'s: a command that SHIPS (`x errors explain`, unlike the planned
        // `x logs tail`) for whoever is holding a terminal, then the instruction as a comment.
        fix: 'x errors explain X_TRANSPORT_UNAVAILABLE --json   # then reconnect and resubscribe: this node is draining',
      });
    }
  }

  /**
   * `expected` is the bridge the caller reserved. Without it a release looks the topic up by name,
   * and after a `close()` cleared the table that name may hold a bridge a LATER subscribe opened.
   */
  release(socket: SyncSocket, name: Topic, expected?: Bridge): void {
    this.#principals.give(socket, name);
    const bridge = this.#bridges.get(name);
    if (!bridge) return;
    if (expected !== undefined && bridge !== expected) return;
    bridge.refs -= 1;
    if (bridge.refs > 0) return;
    unsubscribeWhenOpen(bridge);
    this.#bridges.delete(name);
    this.#init.closed(name);
  }

  close(): void {
    // Set BEFORE the table is walked, because the table is not the whole story: a reservation an
    // in-flight `subscribe` has not opened yet is `sub === null`, so `unsubscribeWhenOpen` does
    // nothing to it and `clear()` drops the entry. That open then lands on a `Bridge` nothing can
    // name — `release` looks the topic up, misses and returns — and its handler keeps calling
    // `deliver` for the life of the process. The same orphan the `Bridge` comment describes, one
    // state earlier, so the open that creates the subscription has to be the thing that closes it.
    this.#closed = true;
    for (const bridge of this.#bridges.values()) unsubscribeWhenOpen(bridge);
    this.#bridges.clear();
  }
}
