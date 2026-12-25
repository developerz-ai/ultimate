// What a sync node does with the change bus: one change in, fanned to the live queries and the
// declared channels; a gap or a reconnect, answered by invalidating both; and one producer KIND
// per table, the other's envelopes dropped. Split out of `sync-node.ts` so the node's lifecycle
// (start, stop, drain) stays readable in one file.

import { logger } from '@ultimat3/core';
import type { ChannelHub } from './channel';
import { detach } from './detach';
import type { LiveQueryRegistry } from './live-query';
import { RealtimeError } from './realtime-error';
import { parseResync } from './replication-resync';
import {
  type ChangeEnvelope,
  type EnvelopeSource,
  parseEnvelope,
  type SeqGapDetector,
} from './replicator-envelope';
import { parseHandover } from './replicator-handover';
import { parseTail } from './replicator-tail';
import type { BusOutage } from './sync-bus-outage';

export interface SyncBus {
  readonly registry: LiveQueryRegistry;
  readonly hub: ChannelHub;
  readonly gaps: SeqGapDetector;
  readonly producers: ProducerKinds;
  /** The node's outage: a bus that reconnected has answered. */
  readonly outage?: Pick<BusOutage, 'answered'> | undefined;
}

/**
 * The WAL replicator and a `recordPublisher` both carrying one table is every committed row twice
 * on every channel. Logged, never thrown: the bus handler must keep serving every other table.
 */
export class ProducerConflictError extends RealtimeError {
  constructor(args: { table: string; kept: EnvelopeSource; dropped: EnvelopeSource }) {
    super({
      code: 'X_REALTIME_PRODUCER_CONFLICT',
      cause:
        `table "${args.table}" is carried by the ${args.kept} and also by a ${args.dropped}, so ` +
        `every committed row would reach its channels twice; this node keeps the ${args.kept} ` +
        `(seen first) and drops the ${args.dropped}'s changes`,
      // One fix for both orders: the replicator carries every entity table it can see, so the
      // publisher is the half that can let go of one.
      fix: `recordPublisher({ entities: [/* every entity but table ${args.table}'s */] })   # where the replicator runs: it already carries every committed row; then restart the sync node`,
    });
  }
}

/**
 * Which producer kind carries each table, decided by the first envelope this node reads for it and
 * kept for the node's life. The other kind's envelopes for that table are dropped and the conflict
 * said once per table (`X_REALTIME_PRODUCER_CONFLICT`). The `x dev` bridge is no producer here: it
 * delivers in-process and stands in for the replicator, skipping a claimed table itself.
 */
export class ProducerKinds {
  readonly #kinds = new Map<string, EnvelopeSource>();
  readonly #said = new Set<string>();

  /** `true` when this envelope's producer kind is the one its table is carried by. */
  admit(envelope: ChangeEnvelope): boolean {
    const table = envelope.change.table;
    const kind = envelope.source ?? 'replicator';
    const kept = this.#kinds.get(table);
    if (kept === undefined) {
      this.#kinds.set(table, kind);
      return true;
    }
    if (kept === kind) return true;
    if (!this.#said.has(table)) {
      this.#said.add(table);
      const conflict = new ProducerConflictError({ table, kept, dropped: kind });
      // FIELDS, never interpolation, and the message is the CODE alone (`pg-preflight.ts`).
      logger.warn(conflict.code, {
        cause: conflict.cause,
        fix: conflict.fix,
        table,
        kept,
        dropped: kind,
      });
    }
    return false;
  }
}

/** The handler a node subscribes to `CHANGE_SUBJECT_ALL` with. */
export function changeHandler(bus: SyncBus): (payload: string) => void {
  return (payload) => {
    // The replicator's own word that the stream has a hole no sequence shows (its slot was
    // recreated): answered as a reconnect is, because it is the same fact — changes never seen.
    const resync = parseResync(payload);
    if (resync !== null) {
      bus.gaps.restart(resync.producer);
      resyncAll(bus, 'live.replication_resync', {
        reason: resync.reason,
        producer: resync.producer,
      });
      return;
    }
    // A replicator run's clean goodbye: the next run, in any process, chains on from it.
    const handover = parseHandover(payload);
    if (handover !== null) {
      if (bus.gaps.handOver(handover)) repairNow(bus, '-handover');
      return;
    }
    // How much a producer has published, with no change behind it: the hole no change shows.
    const tail = parseTail(payload);
    if (tail !== null) {
      if (bus.gaps.heard(tail)) repairNow(bus, '-tail', tail.source !== 'publisher');
      return;
    }
    const envelope = parseEnvelope(payload);
    if (!envelope) return;
    // Before the gap detector: a dropped producer's sequence is no stream this node follows.
    if (!bus.producers.admit(envelope)) return;
    // Fanout is at-most-once over core NATS, so a reconnect is changes this node never saw.
    // Nothing downstream could notice: no window's lsn moved, so no cursor moved, so nothing
    // ever asked for a re-snapshot. A gap invalidates every window here instead, and the
    // subscribers are re-served on the next change to each query.
    const replicated = envelope.source !== 'publisher';
    if (bus.gaps.observe(envelope)) desync(bus, envelope.change.table, replicated);
    // Not awaited: the bus handler must return before the next change, and ordering is the
    // registry's — one serial lane per query id. What this call site owes is the failure. An
    // unhandled rejection here is a fanout that reached nobody, reported as a dead process.
    // A publisher's change has no commit position (its lsn orders nothing across processes), and
    // a window refuses a change below its own lsn as stale: fed one, a live query would drop rows
    // silently. Channels mint their own seq, so they take it (`record-publisher.ts`).
    if (replicated) {
      detach(bus.registry.deliver(envelope.change), 'live.deliver', envelope.change.table);
    }
    // The same stream feeds the declared channels: a write names no channel (axiom 2), and the
    // hub turns this change into `records` frames on every channel it touches.
    bus.hub.deliverChange(envelope.change);
  };
}

/**
 * A bus that reconnected is changes this node never saw, and the gap detector only notices on the
 * NEXT message: with no later write, every window and cursor here stayed behind and every new
 * subscriber joined the stale window. Said by the transport, repaired now.
 */
export function reconnectHandler(bus: SyncBus): () => void {
  return () => {
    bus.outage?.answered();
    resyncAll(bus, 'live.bus_reconnected', {});
  };
}

/** `desync`, repaired at once: a goodbye and a tail have no change behind them to deliver it. */
function repairNow(bus: SyncBus, said: string, replicated = true): void {
  if (desync(bus, said, replicated) > 0) detach(bus.registry.repairMarked(), 'live.repair', said);
}

/** A gap: every window (a replicator's) and every records topic re-read, said once. */
function desync(bus: SyncBus, table: string, replicated = true): number {
  // A publisher's lost change was never a window's (below), so only the channels re-read.
  const marked = replicated ? bus.registry.invalidate() : 0;
  // Channels too: their seq is minted from what this node sees, so the hole is invisible
  // to a ring that would otherwise replay across it as complete history.
  const channelGaps = bus.hub.invalidate();
  const said = { table, desynced: marked, channelGaps };
  // Both count who OWES a re-read, told yet or not, so two zeros is a node nobody was on: on a roll
  // it can start before the new replicator, whose first word is then a gap. Nothing to act on.
  if (marked === 0 && channelGaps === 0) logger.info('live.change_gap', said);
  else logger.warn('live.change_gap', said);
  return marked;
}

/**
 * Every window and every records topic re-read, said once. The producers' counts are KEPT: a change
 * lost after this re-read — a replicator whose own connection dies a moment behind this node's, in
 * the same outage — is a hole only against the count from before it. The windows are repaired NOW: a reconnect and a resync arrive with no change behind them, and a quiet
 * query that moved during the outage has no later change to be repaired by — its page showed the
 * rows from before the outage until the idle sweep (`multi-node.live.test.ts`). A gap seen on a
 * message needs no kick: that message's delivery reaches every stale window (`targets`).
 */
function resyncAll(bus: SyncBus, event: string, fields: Record<string, string>): void {
  const marked = bus.registry.invalidate();
  const channelGaps = bus.hub.invalidate();
  logger.warn(event, { ...fields, desynced: marked, channelGaps });
  if (marked > 0) detach(bus.registry.repairMarked(), 'live.repair', event);
}
