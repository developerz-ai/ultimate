// The bus envelope, both sides: the one encoder every producer writes with (`replicator.ts`,
// `record-publisher.ts`), its decode back into a `ChangeEvent` (rows revived through their entity's
// columns) with the producer and sequence a lost message is visible in, and the detector a `sync`
// node runs over them.

import { isWriteDigest } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import type { Handover } from './replicator-handover';
import { busRow, reviveBusRow } from './replicator-row';
import type { Tail } from './replicator-tail';

/**
 * What the bus actually carries: one change, plus who published it and where in that publisher's
 * stream it sits.
 *
 * Fanout is core NATS — `publish`, no ack, at most once — so a consumer that reads only the change
 * cannot tell "nothing happened" from "eleven changes went past while I was reconnecting". An lsn
 * cannot answer it either: a WAL position is a byte offset, so a legitimate next change is an
 * arbitrary jump forwards. A per-publisher counter is the one number a gap is visible in.
 *
 * Both fields are optional on the wire, so a node reading a publisher that predates them simply
 * detects nothing — the same rule the `snapshot.entity` field follows, on a subject no client sees.
 */
export interface ChangeEnvelope {
  readonly change: ChangeEvent;
  /** Monotonic within `producer`, from 1. `null` from a publisher that does not sequence. */
  readonly seq: number | null;
  /** Identifies one replicator *run*. A new one restarts `seq` — and follows a stream that died. */
  readonly producer: string | null;
  /**
   * Who sequenced it. Absent is the replicator (every publisher that predates the field). A
   * `recordPublisher` says `'publisher'`: its changes carry no commit position, so they feed the
   * declared channels and never a live window, and several publishers run side by side.
   */
  readonly source?: EnvelopeSource;
  /**
   * On a replicator run's FIRST envelope only: the position it resumed from — it publishes every
   * change above it. Envelope version 2 (`v: 2` beside it on the wire); any other version, and
   * every older replicator, sends none, and the node falls back to "a new run is a gap".
   */
  readonly from?: string;
  /** Beside `from`: which tables this run publishes (`carriesOf`), any other is passed over. */
  readonly carries?: string | undefined;
}

/** The envelope version `from` is trusted under. A later one that changes its meaning bumps it. */
const CHAIN_VERSION = 2;

/** The two producers of the change bus: the one WAL replicator, and an app's record publishers. */
export type EnvelopeSource = 'replicator' | 'publisher';

/**
 * Producer side: one change as the bus carries it. Flat — the change plus `seq`, `producer` and,
 * for a record publisher, `source` — so a consumer that only knows the change reads it unchanged
 * (`parseChange`). Rows cross as `busRow` writes them: bytes as base64, revived by the entity.
 */
export function encodeEnvelope(
  change: ChangeEvent,
  seq: number,
  producer: string,
  source?: EnvelopeSource,
  from?: string,
  carries?: string,
): string {
  const row = { ...change, before: busRow(change.before), after: busRow(change.after) };
  return JSON.stringify({
    // Nested, so a node that predates `oversized` finds no table and drops it whole. Flat, it would
    // fold a row with a value missing into its windows; dropped, the next `seq` shows it the hole.
    ...(change.oversized === true ? { oversized: 1, change: row } : row),
    seq,
    producer,
    ...(source === 'publisher' ? { source } : {}),
    ...(from === undefined ? {} : { from, v: CHAIN_VERSION }),
    ...(carries === undefined ? {} : { carries }),
  });
}

/** The frame with its change flat again, whichever way it was written. */
function flat(parsed: object): object {
  const { oversized, change, ...stamp } = parsed as { oversized?: unknown; change?: unknown };
  return oversized === 1 && typeof change === 'object' && change !== null
    ? { ...change, ...stamp, oversized: true }
    : parsed;
}

/** Sync-node side of the bus: decode a published change back into a `ChangeEvent`. */
export function parseChange(payload: string): ChangeEvent | null {
  return parseEnvelope(payload)?.change ?? null;
}

/** The same decode, keeping the two fields a gap is visible in. `parseChange` is this, narrowed. */
export function parseEnvelope(payload: string): ChangeEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const shape = flat(parsed) as Partial<ChangeEvent> & {
      seq?: unknown;
      producer?: unknown;
      source?: unknown;
      entity?: unknown;
      from?: unknown;
      v?: unknown;
      carries?: unknown;
    };
    // `entity` is the field a 24.x replicator wrote the table under. Read, never written: across a
    // rolling deploy to 25.0.0 the replicator and the sync nodes run different builds for minutes,
    // and a node refusing every change of the old one is every live view frozen for that window.
    const table = typeof shape.table === 'string' ? shape.table : shape.entity;
    if (typeof table !== 'string' || typeof shape.lsn !== 'string') return null;
    if (
      shape.op !== 'insert' &&
      shape.op !== 'update' &&
      shape.op !== 'delete' &&
      shape.op !== 'truncate'
    ) {
      return null;
    }
    return {
      change: {
        table,
        op: shape.op,
        before: reviveBusRow(table, shape.before ?? null),
        after: reviveBusRow(table, shape.after ?? null),
        lsn: shape.lsn,
        txid: typeof shape.txid === 'string' ? shape.txid : '',
        orgId: typeof shape.orgId === 'string' ? shape.orgId : null,
        at: typeof shape.at === 'number' ? shape.at : 0,
        // Only the minted shape crosses: a frame decoder refuses anything else, so a malformed
        // label here would cost every member the whole frame rather than one page its echo.
        write: isWriteDigest(shape.write) ? shape.write : null,
        ...(isNames(shape.omitted) ? { omitted: shape.omitted } : {}),
        ...(shape.oversized === true ? { oversized: true as const } : {}),
      },
      seq: typeof shape.seq === 'number' && Number.isFinite(shape.seq) ? shape.seq : null,
      producer: typeof shape.producer === 'string' ? shape.producer : null,
      ...(shape.source === 'publisher' ? { source: 'publisher' as const } : {}),
      ...(shape.v === CHAIN_VERSION && typeof shape.from === 'string' ? { from: shape.from } : {}),
      ...(typeof shape.carries === 'string' ? { carries: shape.carries } : {}),
    };
  } catch {
    return null;
  }
}

/** A non-empty list of property names — the only shape `ChangeEvent.omitted` crosses the bus in. */
const isNames = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.every((name) => typeof name === 'string');

/** What a run's word says of its place behind the one before it. */
type RunWord = Pick<ChangeEnvelope, 'from' | 'carries'>;

/**
 * The consume-side twin of the publisher's counter, and the only thing on a `sync` node that can
 * say "this node missed changes". Publish-side duplicate and out-of-order guards already existed;
 * there was no equivalent here, so a NATS blip during a rolling restart was eleven changes that
 * simply never happened as far as every subscriber on this node could tell.
 *
 * Per producer, because a replicator restart legitimately rewinds the counter. A repeat or a
 * reordering is *not* reported as a gap — the window's own lsn guard refuses those — and neither is
 * the first message this node ever reads: a node that joined late has missed everything by
 * definition, and every subscription it holds started after it did.
 *
 * A NEW producer after a known one IS a gap — unless it says where it resumed `from` and this node
 * has already seen a change at or above it (`#chain`): the new run publishes every change above
 * `from`, so nothing the old run's tail held can be missing. A clean restart chains; a run that
 * resumed above what this node saw (its old tail never arrived) still gaps, and so does every run
 * that says nothing — an older replicator mid-roll, or a start "from now". A run's clean goodbye
 * (`handOver`) raises the chain to how far its slot was confirmed: what a successor in ANOTHER
 * process resumes at, so a deploy chains too, while a crash — no goodbye — still gaps.
 *
 * And unless it carries other TABLES than the run before it (`carriesOf`). That one confirmed the slot
 * past every write to a table it did not know, so "everything up to here was published" is not true of
 * such a table: a page opened on one while a deploy added it was never told of the writes meanwhile.
 *
 * Only a REPLICATOR run succeeds another. Record publishers (`source: 'publisher'`) run side by
 * side, one per app process, so a new one says nothing about the others; and a replicator run
 * after a publisher is no successor either. A hole inside any one producer's sequence is a gap.
 */
export class SeqGapDetector {
  readonly #next = new Map<string, number>();
  /**
   * Replicator runs read — the producers a NEW replicator run succeeds — each with the tables it said
   * it carries; `undefined` for one that has not said.
   */
  readonly #runs = new Map<string, string | undefined>();
  /**
   * The highest replicator lsn this node has read, and the run that brought it there: every change at
   * or below it has been seen, of the tables THAT run carries. A word of another run that comes late
   * and lower moves neither.
   */
  #chain: { readonly lsn: string; readonly run: string } | null = null;

  /** `true` when at least one message between the last one and this one was never delivered. */
  observe(envelope: ChangeEnvelope): boolean {
    const { producer, seq } = envelope;
    if (producer === null || seq === null) return false;
    const expected = this.#next.get(producer);
    const replicator = envelope.source !== 'publisher';
    const succeeds =
      replicator && expected === undefined && this.#runs.size > 0 && !this.#chains(envelope, seq);
    if (replicator) {
      this.#read(envelope);
      this.#settle(succeeds, producer, envelope.change.lsn);
    }
    // Never backwards: a redelivery must not lower the bar and turn the next legitimate message
    // into a gap of its own.
    this.#next.set(producer, Math.max(expected ?? 0, seq + 1));
    return succeeds || (expected !== undefined && seq > expected);
  }

  /**
   * A replicator run's clean goodbye. `true` when its tail never reached this node (a hole before
   * the handover's `seq`), or it is a run this node never saw start that cannot chain. Either way
   * the chain rises to `through`: everything below it was published, and a gap is re-read now.
   */
  handOver(handover: Handover): boolean {
    const { producer, seq } = handover;
    const expected = this.#next.get(producer);
    const gap =
      expected === undefined ? this.#runs.size > 0 && !this.#chains(handover, seq) : seq > expected;
    this.#read(handover);
    this.#next.set(producer, Math.max(expected ?? 0, seq + 1));
    this.#settle(gap, producer, handover.through);
    return gap;
  }

  /**
   * How much a producer has published, said with no change behind it (`replicator-tail.ts`).
   * `true` when this node is missing some of it — or cannot tell, which is the same answer: a run
   * it never read, that does not resume where this node got to. Only a `beat` is believed by a
   * node that has read no run at all, as the first change it reads is.
   */
  heard(tail: Tail): boolean {
    const { producer, sent, source } = tail;
    const expected = this.#next.get(producer);
    this.#next.set(producer, Math.max(expected ?? 0, sent + 1));
    if (source === 'publisher') return sent >= (expected ?? 1);
    const placed =
      expected === undefined
        ? this.#chains(tail, sent + 1) || (tail.beat === true && this.#runs.size === 0)
        : sent < expected;
    this.#read(tail);
    this.#settle(!placed, producer, tail.through ?? null);
    return !placed;
  }

  /** A new timeline, said by the run that opened it: only what `producer` sends from here counts. */
  restart(producer: string): void {
    this.forget();
    this.#runs.set(producer, undefined);
    this.#next.set(producer, 1);
  }

  /** A run's first word resuming at or below what this node has already seen, of the same tables. */
  #chains({ from, carries }: RunWord, seq: number): boolean {
    if (from === undefined || seq !== 1 || this.#chain === null) return false;
    return from <= this.#chain.lsn && carries === this.#runs.get(this.#chain.run);
  }

  /** Not every word of a run says its tables; one that does not leaves what the run said before. */
  #read({ producer, carries }: { readonly producer: string | null } & RunWord): void {
    if (producer !== null) this.#runs.set(producer, carries ?? this.#runs.get(producer));
  }

  /**
   * The chain after a message at `lsn`. A gap SETS it: everything committed by now is re-read, and
   * the position may be a new timeline's, below the old one's — a chain kept above it would answer
   * "seen" for changes nobody sent. Otherwise it only rises.
   */
  #settle(gap: boolean, run: string, lsn: string | null): void {
    if (lsn === null) {
      if (gap) this.#chain = null;
    } else if (gap || this.#chain === null || lsn > this.#chain.lsn) this.#chain = { lsn, run };
  }

  /** Producers this node has read. Bounded by replicator restarts, so it is swept on a drain. */
  forget(): void {
    this.#next.clear();
    this.#runs.clear();
    this.#chain = null;
  }
}
