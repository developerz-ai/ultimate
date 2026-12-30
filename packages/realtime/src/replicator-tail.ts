// Single responsibility: a change producer's TAIL — "run P has put N changes on the bus" — said
// with no change behind it: its subject, its bytes, its decode, and the publish.
//
// Core NATS answers a publish before any server has the bytes, and the slot is confirmed past the
// change either way: Postgres never sends it again. A message published into a connection that was
// already dead is therefore gone, and a hole in a sequence only shows on the message AFTER it. On a
// quiet app there is none. So the count itself is said: when a run starts, each time the producer's
// connection comes back, and as often as the slot is confirmed.
//
// THE GUARANTEE that leaves: a change committed while the slot exists reaches a sync node, or that
// node re-reads every window and channel — on the producer's next reconnect, within one status
// interval (10 s) of a live stream, or when the next run starts, whichever is first. Never "until
// the next write". At most once on the bus, never silently less.

import { logger, renderThrowable } from '@ultimat3/core';
import type { Transport } from './fanout';
import { busAway } from './replicator-publish';

/**
 * Under `x.change.>`, so every node already subscribed hears it, on a token no table can spell
 * (`-`). A node that predates it reads no `table` and drops it: it learns of a hole from the next
 * change, as it always has.
 */
export const TAIL_SUBJECT = 'x.change.-tail';

const PREFIX = '{"tail":1,';

export interface Tail {
  readonly producer: string;
  /** The last `seq` it got onto the bus; 0 for none yet. */
  readonly sent: number;
  /** Every change at or below this was published, by this run or before it (`ChangeFeed.position`). */
  readonly through?: string;
  /** Where the run resumed — read only while it has published nothing. */
  readonly from?: string;
  /** Which tables the run publishes (`carriesOf`): a node that joined meanwhile hears it here. */
  readonly carries?: string | undefined;
  /**
   * Said on the confirm timer, with nothing known to have gone wrong. A node that has never read a
   * replicator run takes the count from it; from any OTHER tail it re-reads, because a run that
   * started, or a connection that dropped, may have lost what it cannot place.
   */
  readonly beat?: boolean;
  /** A `recordPublisher`'s: its changes feed the channels only (`ChangeEnvelope.source`). */
  readonly source?: 'publisher';
}

export function encodeTail(tail: Tail): string {
  const { producer, sent, through, from, carries, beat, source } = tail;
  return `${PREFIX}${JSON.stringify({
    producer,
    sent,
    ...(through === undefined ? {} : { through }),
    ...(from === undefined ? {} : { from }),
    ...(carries === undefined ? {} : { carries }),
    ...(beat === true ? { beat } : {}),
    ...(source === undefined ? {} : { source }),
  }).slice(1)}`;
}

/** The tail, or `null` for every other payload — a change envelope, a resync, a handover. */
export function parseTail(payload: string): Tail | null {
  if (!payload.startsWith(PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { producer, sent, through, from, carries, beat, source } = parsed as {
      [K in keyof Tail]?: unknown;
    };
    if (typeof producer !== 'string') return null;
    if (typeof sent !== 'number' || !Number.isInteger(sent) || sent < 0) return null;
    return {
      producer,
      sent,
      ...(typeof through === 'string' ? { through } : {}),
      ...(typeof from === 'string' ? { from } : {}),
      ...(typeof carries === 'string' ? { carries } : {}),
      ...(beat === true ? { beat } : {}),
      ...(source === 'publisher' ? { source } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Best effort, and never a rejection: whether the bus took it. One that is away refuses it, and the
 * reconnect that ends that says it again.
 */
export async function sayTail(transport: Transport, tail: Tail): Promise<boolean> {
  try {
    await transport.publish(TAIL_SUBJECT, encodeTail(tail));
    return true;
  } catch (thrown) {
    if (!busAway(thrown)) {
      logger.warn('replicator.tail_unpublished', { error: renderThrowable(thrown) });
    }
    return false;
  }
}
