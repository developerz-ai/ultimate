// One queued write, from the head of the queue to its end: sent, asked about again, or refused and said.
// Every way out of here keeps the queue's promise (`page-outbox.ts`): saved once, or the person is told.

import { isUltimateError, type UltimateError } from '@ultimat3/core/page';
import type { MutationSender, OfflineQueue, QueuedMutation } from './offline-queue';
import { toQueueError } from './offline-queue';
import type { AskAgain } from './outbox-ask-again';
import { withinWait } from './outbox-send';
import { knownOffline, type OutboxEntry } from './outbox-slot';
import {
  neverSettled,
  outlived,
  ownerIsAbsent,
  turnedAway,
  unanswered,
  verdictOn,
} from './outbox-verdict';
import { OfflineQueueAbandonedError } from './page-errors';
import { peekPageRealtime } from './page-store';
import type { Scheduler } from './thundering-herd';

/**
 * One principal's open queue, and its scope: what the drain lock is named after and what every
 * replay names as its owner. The queue a write sits in IS its binding, so an entry written by a
 * build older than the header is bound too, with nothing to migrate.
 */
export interface Held {
  readonly queue: OfflineQueue;
  readonly scope: string | undefined;
  /** A signed-in principal's: only such a queue can have its session go missing. */
  readonly signedIn: boolean;
}

/** The optimistic twins a replay settles or takes back — the page's record store. */
export interface OutboxOverlays {
  settle(key: string, carried?: ReadonlySet<string>): void;
  drop(key: string): void;
}

/** One write, over whatever carries it. `signal` aborts once nobody waits for the answer any more. */
export type OutboxSend = (
  entry: OutboxEntry,
  carried: Set<string>,
  scope: string | undefined,
  signal: AbortSignal,
) => Promise<unknown>;

export interface DeliveryInit {
  readonly send: OutboxSend;
  readonly schedule: Scheduler | undefined;
  readonly now: () => number;
  readonly warn: (error: UltimateError) => void;
  readonly overlays: () => OutboxOverlays | undefined;
  readonly asks: Pick<AskAgain, 'stopped'>;
  /** The queue of `scope` changed on the disk: this page and every other tab are told. */
  readonly moved: (scope: string | undefined) => void;
}

export function delivery(init: DeliveryInit): (held: Held) => MutationSender {
  const { now, warn, overlays } = init;
  /** The write last said to be waiting behind an answer that is not the app's: once, not per ask. */
  let told: string | undefined;
  return ({ queue, scope, signedIn }) => {
    /**
     * Out of the way, never resent, kept with its input and its error until the page dismisses it. What
     * is behind it goes on in order: a write that needed this one is the server's to refuse, and is
     * reported the same way.
     */
    const refuse = async ({ key }: QueuedMutation, error: unknown): Promise<void> => {
      // A full disk must not cost the person the news: memory holds the refusal (`QueueDisk.refused`
      // says so), and a page that reads the old copy later asks again under the key.
      await queue.fail(key, toQueueError(error)).catch(() => undefined);
      countRefusal();
      if (isUltimateError(error)) warn(error);
      init.moved(scope);
      overlays()?.drop(key);
    };
    return async (mutation) => {
      const { key, name, input, http, faultedAt } = mutation;
      const carried = new Set<string>();
      const at = now();
      // Never sent again, whoever would answer: past the day a replay is a second write.
      if (outlived(mutation, at)) {
        mutation.mayHaveLanded = true;
        return refuse(mutation, neverSettled(mutation));
      }
      try {
        // Between two writes of one pass the connection can go, and a POST that cannot leave must not
        // count as one that did.
        if (knownOffline()) throw unanswered('network', 'the browser is offline');
        // A disk that refuses the mark must not cost the write, which would wait on it for good: the
        // mark in memory holds, and only a page that dies before the answer loses it.
        await queue.leaving(mutation, at).catch(() => undefined);
        // The principal can leave during that write, and nothing goes out under the next one's session.
        if (queue.abandoned) throw new OfflineQueueAbandonedError({ name });
        const entry = { key, name, input, ...(http === undefined ? {} : { http }) };
        await withinWait((signal) => init.send(entry, carried, scope, signal), init.schedule);
      } catch (error) {
        const absent = ownerIsAbsent(error, signedIn);
        const coded = isUltimateError(error) ? error : undefined;
        if (absent && !queue.abandoned && coded !== undefined) warn(coded);
        // A yes that is not the app's. Said the first time, and waited out whatever it is: it may be one
        // node of a deploy. The second time, with the app there, it is how things are (`outbox-send.ts`).
        const strange = coded?.meta?.['failure'] === 'body' && told !== key;
        const verdict =
          absent || queue.abandoned || strange
            ? 'wait'
            : verdictOn(mutation, error, faultedAt !== undefined);
        // The network, a server asking to be asked again, or a session that is not this queue's
        // owner: stays queued, and the pass stops so nothing behind it overtakes it. So does a
        // queue whose principal left mid-send.
        if (verdict === 'wait') {
          if (queue.abandoned) throw error;
          if (faultedAt === undefined && turnedAway(error)) {
            Reflect.deleteProperty(mutation, 'faultedAt');
          }
          if (strange) {
            told = key;
            warn(coded);
          }
          init.asks.stopped(mutation, absent ? null : (coded ?? null));
          throw error;
        }
        if (verdict === 'refused') return refuse(mutation, error);
      }
      // The principal changed while this was on the wire: its store and its twins are already
      // gone, and what is on the page now is somebody else's.
      if (queue.abandoned) return;
      // As in `refuse`: saved is saved, whether or not the disk can forget it.
      await queue.ack(key).catch(() => undefined);
      init.moved(scope);
      const store = overlays();
      try {
        // Exactly as a live write settles: a row the answer did not carry keeps its overlay until
        // the server's row for it arrives.
        store?.settle(key, carried);
      } catch {
        // A custom merge that answered no row: the server's truth stands.
        store?.drop(key);
      }
    };
  };
}

/** `useMutationQueue().failed`: a refused write counts there whichever way it was sent. */
function countRefusal(): void {
  const writes = peekPageRealtime()?.writes;
  if (writes === undefined) return;
  writes.failed += 1;
  for (const listener of writes.listeners) listener();
}
