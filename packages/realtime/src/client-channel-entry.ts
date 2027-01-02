// One channel this page holds: what a holder names and is handed, the state its frames move, and the
// sid it is subscribed under. The book that keeps them and re-reads them is `client-channels.ts`.

import type { PresenceEvent } from './channel-presence';
import type { JsonObject } from './json';
import type { HeldLanding } from './record-landings';
import type { ChannelRecordsFrame } from './sync-protocol';

/** What a browser needs of a `channel()` declaration: its name, its topic rule, its catch-up read. */
export interface ChannelRef<K extends string = string> {
  readonly name: string;
  readonly catchUp: string;
  /** `false`: the channel keeps nobody as being there, and is never asked who is. */
  readonly presence?: boolean;
  topic(params: Readonly<Record<K, string>>): string;
}

export type ChannelState = 'joining' | 'live' | 'catching-up' | 'offline' | 'failed';

export interface ChannelHandlers {
  /** Page state captured before its read, independent of the records cursor. */
  readonly position?: string;
  /** Re-read the page (scheduleRefresh). Stays catching-up until release or a new socket join. */
  readonly onGap?: () => void;
  /** An app's own ephemeral `events` frame on this channel. Never written to the store. */
  readonly onEvent?: (event: JsonObject) => void;
  /** A presence roster or delta — the `events` frames `readPresence` recognises. */
  readonly onPresence?: (event: PresenceEvent) => void;
}

export interface ChannelEntry {
  readonly topic: string;
  readonly name: string;
  readonly catchUp: string;
  readonly params: Readonly<Record<string, string>>;
  /**
   * Keyed by a token minted per `hold`, never by the handlers object: two holders passing ONE
   * object (a module-level const) are two holds, and keyed by it the first release dropped the
   * topic under the second.
   */
  readonly holders: Map<object, ChannelHandlers>;
  readonly listeners: Set<() => void>;
  state: ChannelState;
  error: unknown;
  /** Each page read needs its own comparison, distinct from ordinary event delivery. */
  readonly positions: Map<string, 'pending' | 'current' | 'gap'>;
  /** The epoch the cursor counts in; `null` before the first frame. */
  epoch: string | null;
  /** Highest seq with no hole below it — what a resubscribe resumes from. */
  contiguous: number | null;
  /** Applied seqs above `contiguous`: a replay that fills a hole is new, one above is a duplicate. */
  readonly above: Set<number>;
  /** Frames that arrived while the catch-up read was in flight, applied after it lands. */
  buffered: ChannelRecordsFrame[] | null;
  /**
   * A gap announced while a read was in flight: one more read follows it, in this epoch (or the
   * current one when the gap named none). A flag, never a count — the `coalesceReloads` shape.
   */
  again: { readonly epoch: string | undefined } | null;
  /** The read is not in flight: it failed, and waits for a retry with `buffered` still held. */
  waiting: boolean;
  /** Consecutive failed reads — the retry curve's attempt number. */
  failures: number;
  /** Disarms the scheduled retry. */
  disarm: (() => void) | null;
  /** The read ANSWERED and waits on this page's writes in flight (`catch-up-hold.ts`). */
  landing: HeldLanding | null;
}

export interface ChannelMembership extends Disposable {
  readonly topic: string;
  state(): ChannelState;
  error(): unknown;
  onChange(listener: () => void): () => void;
  release(): void;
}

/**
 * The one refusal that is the NODE's condition and not its verdict: its bus is away
 * (`X_TRANSPORT_UNAVAILABLE`). Everything else an `ack` carries — a policy denial, an unknown
 * channel, a cap — is a decision and terminal. Read off `unknown`: a refusal is the node's data.
 */
export function isTransientRefusal(error: unknown): boolean {
  return (
    (error as { readonly code?: unknown } | null | undefined)?.code === 'X_TRANSPORT_UNAVAILABLE'
  );
}

/** The writes the frames held behind a read name — each lands, and settles, with the read. */
export function echoes(entry: ChannelEntry): string[] {
  const named: string[] = [];
  for (const frame of entry.buffered ?? []) if (frame.write !== undefined) named.push(frame.write);
  return named;
}

/** A channel membership's sid is its topic behind this — what the socket engine routes on too. */
export const CHANNEL_SID_PREFIX = 'channel:';

/** One sid per topic: re-sending it after a reconnect is the same membership, not a second one. */
export function sidOf(entry: Pick<ChannelEntry, 'topic'>): string {
  return `${CHANNEL_SID_PREFIX}${entry.topic}`;
}
