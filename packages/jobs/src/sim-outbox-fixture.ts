// The outbox as the relay's process reaches it: every call parked for the schedule to land, as the
// worker's calls to the queue are (`sim-view-fixture.ts`).

import type { OutboxRecord, OutboxStore } from './outbox';
import type { SimActor } from './sim-fleet-fixture';
import type { SimViewOptions } from './sim-view-fixture';
import { codeOf } from './sim-view-fixture';

/** The outbox as the relay's process sees it. */
export function simOutbox(
  actor: SimActor,
  store: OutboxStore,
  options: SimViewOptions,
): OutboxStore {
  const { fleet, log, signals } = options;
  const names = (ids: readonly string[]): string => ids.map(log.names.row).join(' ');
  const call = <T>(label: string, send: () => Promise<T>, show: (value: T) => string) =>
    fleet.call(actor, label, send, (answer) => {
      const told = 'error' in answer ? `! ${codeOf(answer.error)}` : show(answer.value);
      log.trace(`${signals.now()} ${actor.name} ${label} -> ${told}`);
    });
  return {
    stage: (tx, record) => store.stage(tx, record),
    commit: (tx) => store.commit(tx),
    rollback: (tx) => store.rollback(tx),
    claim: (limit) =>
      call(
        'outbox.claim',
        () => store.claim(limit),
        (rows: readonly OutboxRecord[]) => names(rows.map((row) => row.id)) || 'nothing',
      ),
    release: (ids, claimant) =>
      call(
        `outbox.release ${names(ids)}`,
        () => store.release?.(ids, claimant) ?? Promise.resolve(),
        () => 'ok',
      ),
    markPublished: (id, at, claimant) =>
      call(
        `outbox.mark ${names([id])}`,
        () => store.markPublished(id, at, claimant),
        () => 'ok',
      ),
    markPublishedMany: (ids, at, claimant) =>
      call(
        `outbox.mark ${names(ids)}`,
        () => store.markPublishedMany?.(ids, at, claimant) ?? Promise.resolve(),
        () => 'ok',
      ),
    pendingCount: () => store.pendingCount(),
  };
}
