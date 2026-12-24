// The judge's third part: how many bodies run at once under a job's cap and under a limiter, counted
// from the slots the store granted, renewed and took back.

import { jobLeaseKey } from './leases';
import { limiterLeaseKey } from './limiter-gate';
import type { SimEventOf, SimRecorded } from './sim-history-fixture';
import { simJobName } from './sim-jobs-fixture';
import type { SimModel } from './sim-oracle-fixture';

export function followCaps(model: SimModel): (event: SimRecorded) => void {
  interface LiveBody {
    readonly key: readonly {
      readonly lease: string;
      readonly who: string;
      readonly limit: number;
    }[];
    readonly what: string;
    readonly worker: string;
  }
  const bodies = new Map<number, LiveBody>();
  const slots = new Map<string, SimEventOf<'slot'>>();

  /** How many bodies run under a live slot of `lease`: one per slot, however many share a holder. */
  const running = (lease: string, at: number): number => {
    const holders = [...bodies.values()].flatMap((body) =>
      body.key.filter((one) => one.lease === lease).map((one) => one.who),
    );
    let count = 0;
    for (const holder of new Set(holders)) {
      const held = [...slots.values()].filter(
        (slot) => slot.key === lease && slot.who === holder && slot.until > at,
      ).length;
      count += Math.min(held, holders.filter((one) => one === holder).length);
    }
    return count;
  };

  return (event) => {
    if (event.is === 'slot') {
      const id = `${event.key}#${event.slot}`;
      if (event.did !== 'released') slots.set(id, event);
      else if (slots.get(id)?.holder === event.holder) slots.delete(id);
      return;
    }
    if (event.is === 'aborted' || event.is === 'left') {
      bodies.delete(event.body);
      return;
    }
    if (event.is === 'died') {
      for (const [id, body] of bodies) if (body.worker === event.worker) bodies.delete(id);
      return;
    }
    if (event.is !== 'entered') return;
    const spec = model.program.jobs[event.job];
    const cap = spec?.cap;
    const key = [
      ...(cap === undefined
        ? []
        : [
            {
              lease: jobLeaseKey(simJobName(event.job), cap.keyed ? event.key : undefined),
              who: `${event.worker}:${event.id}`,
              limit: cap.limit,
            },
          ]),
      ...(spec?.limited === true
        ? [
            {
              lease: limiterLeaseKey('sim-vendor', 'concurrency'),
              who: event.runId,
              limit: model.program.vendorLimit,
            },
          ]
        : []),
    ];
    bodies.set(event.body, { key, what: event.id, worker: event.worker });
    for (const one of key) {
      const rule = one.lease.startsWith('limiter:') ? 'over-limiter' : 'over-cap';
      const held = [...slots.values()].some(
        (slot) => slot.key === one.lease && slot.who === one.who && slot.until > event.at,
      );
      // Its lease lapsed as it was being admitted: the next renewal ends it, slot or no slot.
      const row = model.rows.get(event.id);
      const leased = row?.claims === event.claim && row.until > event.at;
      if (!held && leased)
        model.broke(rule, event.at, `${event.id} runs with no slot of ${one.lease}`);
      const count = running(one.lease, event.at);
      if (count > one.limit) {
        model.broke(
          rule,
          event.at,
          `${count} bodies run under ${one.lease}, whose limit is ${one.limit}`,
        );
      }
    }
  };
}
