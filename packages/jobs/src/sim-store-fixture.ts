// The stores a simulated program runs against, behind one seam: the real driver, the real outbox,
// one transaction to stage in, and a clock the store itself reads. Memory here; Postgres and Redis
// are `sim-store-live-fixture.ts`, which only the live suite loads.

import type { Clock } from '@ultimat3/core';
import type { Tx } from '@ultimat3/entity';
import type { JobDriver } from './driver';
import { memoryJobDriver } from './driver-memory';
import type { OutboxStore } from './outbox';
import { memoryOutboxStore } from './outbox';

export interface SimBackend {
  readonly driver: JobDriver;
  /** The outbox as the relay named `relay` holds it: a claim is fenced on the process that took it. */
  outbox(relay: string): OutboxStore;
  /** One transaction: what `work` stages is published only when it commits. */
  transaction(work: (tx: Tx) => Promise<void>, end: 'commit' | 'rollback'): Promise<void>;
  close(): Promise<void>;
}

export interface SimStore {
  readonly name: string;
  /**
   * Empty, and reading `clock` as its own now. A store that answers one call with several statements
   * awaits `between` before each: other processes may move there, or the connection be lost.
   */
  open(clock: Clock, between: () => Promise<void>): Promise<SimBackend>;
}

export const simTx = (): Tx => ({ id: crypto.randomUUID(), onRollback: () => undefined }) as Tx;

export const memoryTransaction =
  (outbox: OutboxStore): SimBackend['transaction'] =>
  async (work, end) => {
    const tx = simTx();
    await work(tx);
    await (end === 'commit' ? outbox.commit(tx) : outbox.rollback(tx));
  };

export const memorySimStore: SimStore = {
  name: 'memory',
  open: (clock) => {
    const driver = memoryJobDriver({ clock });
    const outbox = memoryOutboxStore({ clock });
    return Promise.resolve({
      driver,
      outbox: () => outbox,
      transaction: memoryTransaction(outbox),
      close: () => driver.close(),
    });
  },
};
