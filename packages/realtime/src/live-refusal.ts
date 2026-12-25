// What the node answers when it refuses: an `ack` whose `ref` is the sid, so the client's window
// renders `failed` with the code, cause and fix instead of going quiet. A refusal that is only "not
// now" says when to ask again; without that the window stayed `failed` until the page was reloaded.

import { classifyThrown, logger } from '@ultimat3/core';
import { isClientFault } from './errors';
import { dependencyFailures, reportFailure } from './failure-report';
import type { SyncSocket } from './socket';
import type { BusOutage } from './sync-bus-outage';
import { ackRefOf } from './sync-frames';
import { type Frame, PROTOCOL_VERSION, toWireError, type WireError } from './sync-protocol';
import type { Rng } from './thundering-herd';

/** The seconds a page refused for a moment waits: at least the first, drawn across the second. */
const ASK_AGAIN_AFTER_S = 2;
const ASK_AGAIN_SPREAD_S = 4;

/**
 * Would the same subscribe have a real chance a moment later? As its package classified the code.
 * `X_DB_UNAVAILABLE` is named here because `@ultimat3/db` leaves it unclassified on purpose (a job
 * must not read it as final), and a failover is what this is for.
 */
function isNotNow(error: unknown, code: string): boolean {
  return code === 'X_DB_UNAVAILABLE' || classifyThrown(error) === 'retryable';
}

/** `toWireError`, with a delay on a refusal that will pass: drawn, so a fleet is not re-asked at once. */
function refusalOf(error: unknown, rng: Rng): WireError {
  const wire = toWireError(error);
  if (wire.retryAfterSeconds !== undefined || !isNotNow(error, wire.code)) return wire;
  return { ...wire, retryAfterSeconds: ASK_AGAIN_AFTER_S + rng() * ASK_AGAIN_SPREAD_S };
}

const refuse = (socket: SyncSocket, ref: string, error: unknown, rng: Rng): boolean =>
  socket.send({
    type: 'ack',
    v: PROTOCOL_VERSION,
    ref,
    lsn: null,
    error: refusalOf(error, rng),
  });

/** A live subscription refused AFTER it was served, by the node itself. */
export function refuseSubscription(
  socket: SyncSocket,
  sid: string,
  error: unknown,
  rng: Rng = Math.random,
): void {
  // Read, never assumed: the subscription is already gone, so a dropped refusal leaves a client
  // waiting on a window nothing serves — the log is the only trace it would leave.
  if (!refuse(socket, sid, error, rng)) {
    logger.warn('sync.refusal_dropped', { socketId: socket.id, sid });
  }
}

export interface FrameRefusals {
  /** The frame was served. A live query's subscribe is a read answered: an outage of it is over. */
  served(frame: Frame): void;
  /** The frame threw: the ack says what the client did wrong, the monitor what this node did. */
  refused(socket: SyncSocket, frame: Frame | null, error: unknown): void;
}

/**
 * The refusals of inbound frames. The monitor hears only the node's own faults, the rule the HTTP
 * pipeline applies at `status >= 500`; and an outage that pages keep asking through is one log line.
 */
export function frameRefusals(outage: BusOutage, rng: Rng = Math.random): FrameRefusals {
  const reads = dependencyFailures('sync.frame');
  return {
    served(frame) {
      if (frame.type === 'subscribe' && frame.op === 'add' && frame.target.kind === 'query') {
        reads.passed();
      }
    },
    refused(socket, frame, error) {
      if (!outage.refused(error, 'sync.frame') && !isClientFault(error)) {
        const ids = { socketId: socket.id };
        if (isNotNow(error, toWireError(error).code)) reads.failed(error, ids);
        else reportFailure(error, 'sync.frame', ids);
      }
      refuse(socket, ackRefOf(frame, socket.id), error, rng);
    },
  };
}
