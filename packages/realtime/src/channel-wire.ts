// The three channel frames a node sends, and the subscribe target a client sends — browser-safe
// types, members of `sync-protocol.ts`'s `Frame` union since protocol 3. `records` writes the page's store; `events` never does; `replay-gap` is the server's
// verdict to re-read records, or to call onGap for a page-position comparison.

import type { Row } from '@ultimat3/core/page';
import type { JsonObject } from './json';

/** Where a resubscribe resumes: the last `records` frame the client applied on this channel. */
export interface ChannelSince {
  readonly epoch: string;
  readonly seq: number;
}

/** `subscribe.target` for a declared channel. `channel` is the declaration NAME, never a topic. */
export interface ChannelSubscribeTarget {
  readonly kind: 'channel';
  readonly channel: string;
  readonly params: Readonly<Record<string, string>>;
  readonly since?: ChannelSince;
  readonly eventPosition?: string;
  /** Stable seat identity when sid routes a particular tab's comparison. */
  readonly membershipSid?: string;
}

/** type → record key → row: the same keyed shape as core's `RecordEnvelope.records`. */
export type ChannelAdopt = Readonly<Record<string, Readonly<Record<string, Row>>>>;
/** type → record keys to drop. */
export type ChannelRemove = Readonly<Record<string, readonly string[]>>;

/**
 * One committed change on one channel. `channel` is the TOPIC (`name.param1.param2`), which the
 * client derives from the same declaration. `seq` counts up by one per frame within `epoch`; a
 * numeric hole is NOT a gap (a row the socket may not see is skipped for that socket) — only
 * `replay-gap` is.
 */
export interface ChannelRecordsFrame {
  readonly type: 'records';
  readonly v: number;
  readonly channel: string;
  readonly seq: number;
  readonly epoch: string;
  readonly adopt?: ChannelAdopt;
  readonly remove?: ChannelRemove;
  /**
   * The write that produced this change: `writeDigest` of the idempotency key its request carried
   * (`@ultimat3/core`), never the key. Absent for a write no page keyed — a job, a script, SQL.
   * The page whose pending write this names settles it against these rows in the same
   * notification, so its own echo is never painted under its own optimistic twin.
   */
  readonly write?: string;
}

/** Ephemeral (typing, a cursor, a toast). No seq, never written to the store, never replayed. */
export interface ChannelEventsFrame {
  readonly type: 'events';
  readonly v: number;
  readonly channel: string;
  readonly event: JsonObject;
  readonly eventPosition?: string;
  /** Only a comparison reply carries this, never a published event. */
  readonly comparisonSid?: string;
  /**
   * Compares the requested page token, not the server's current position. Only `unchanged`
   * confirms the token. Ordinary events and legacy rosters can omit the verdict.
   */
  readonly comparisonVerdict?: 'unchanged' | 'changed' | 'unknown';
}

/** Re-run the records catch-up read; with eventPosition, notify onGap instead (no records read). */
export interface ReplayGapFrame {
  readonly type: 'replay-gap';
  readonly v: number;
  readonly channel: string;
  readonly epoch: string;
  /** Echo of the requested page token, including unknown verdicts, for routing to its askers. */
  readonly eventPosition?: string;
}

export type ChannelWireFrame = ChannelRecordsFrame | ChannelEventsFrame | ReplayGapFrame;
