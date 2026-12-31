// What `jobBatch` asks a driver that can say: which rows its children would meet (`holderIds`), and
// which of them wait behind a run a cancel is undoing (`behind`). Both optional, and a driver without
// one is asked nothing here. A wrong answer is a batch that waits for a job which never comes, or
// ends before one that does. Type-only imports from `@ultimat3/jobs`: the barrel never loads it.

import { expect } from 'bun:test';
import { uuidV7 } from '@ultimat3/core';
import type { EnqueueRequest, JobDriver } from '@ultimat3/jobs';
import type { JobDriverCheck } from './job-driver-checks';
import { cannotCancel, charged } from './job-driver-checks-cancelled';

let minted = 0;

/** As `job-driver-checks-enqueue.ts`: due by any clock, and by none. */
const LONG_AGO = 1;
const FAR_AHEAD = Date.UTC(9999, 0, 1);
const WORKER = 'w-batch';

type Child = EnqueueRequest & { readonly id: string };

/** A job of this check's own, and one request of it under a fresh id: a child of a batch has one. */
const scope = () => {
  minted += 1;
  const tag = `${process.pid.toString(36)}-b${minted.toString(36)}`;
  const at = { queue: `conformance-${tag}`, name: `conformance.job-${tag}`, maxAttempts: 3 };
  const child = (idempotencyKey: string, extra: Partial<EnqueueRequest> = {}): Child => ({
    ...at,
    input: {},
    idempotencyKey,
    runAt: LONG_AGO,
    ...extra,
    id: extra.id ?? uuidV7(),
  });
  return { at, child };
};

const claimOne = async (driver: JobDriver, queue: string) => {
  const how = { queues: [queue], limit: 10, visibilityTimeoutMs: 30_000, workerId: WORKER };
  const [row, ...rest] = await driver.claim(how);
  expect(rest).toEqual([]);
  return row ?? expect.unreachable('one row was due');
};

export const BATCH_CHECKS: readonly JobDriverCheck[] = [
  {
    name: 'holderIds names, in order, the row each request would meet: by its own id, else its key; it adds none',
    async run(driver) {
      if (driver.holderIds === undefined) return;
      const { at, child } = scope();
      const ended = await driver.enqueue(child('ended'));
      const last = await claimOne(driver, at.queue);
      expect(await driver.ack(last.id, { workerId: WORKER, claim: last.claim })).toBe(true);
      const running = await driver.enqueue(child('running'));
      expect((await claimOne(driver, at.queue)).id).toBe(running.id);
      const waiting = await driver.enqueue(child('waiting', { runAt: FAR_AHEAD }));

      const asked: readonly (readonly [EnqueueRequest, string | undefined])[] = [
        [child('nobody'), undefined],
        [child('waiting'), waiting.id],
        [child('running'), running.id],
        // An ended row gives its key back, and its own id is its for good.
        [child('ended'), undefined],
        [child('ended', { id: ended.id }), ended.id],
        // The key of another tenant, or of another job, is another key.
        [child('waiting', { tenantId: 'org-1' }), undefined],
        [{ ...child('waiting'), name: scope().at.name }, undefined],
      ];
      // Strict: a place left out at the end is not one that says `undefined`.
      expect(await driver.holderIds(asked.map(([request]) => request))).toStrictEqual(
        asked.map(([, holder]) => holder),
      );
      expect(await driver.holderIds([])).toStrictEqual([]);
      // A read: the key nobody held is still nobody's.
      const own = child('nobody');
      expect(await driver.enqueue(own)).toMatchObject({ id: own.id, deduped: false });
      expect((await claimOne(driver, at.queue)).id).toBe(own.id);
    },
  },
  {
    name: 'holderIds names no run a cancel is undoing for its key: an enqueue of it runs after that one',
    async run(driver) {
      if (driver.holderIds === undefined || cannotCancel(driver)) return;
      const { send, one, cancel, undone, first } = await charged(driver);
      expect(await driver.holderIds([send(2)])).toStrictEqual([first.id]);
      expect(await cancel(first.id)).toBe('ready');
      expect(await driver.holderIds([send(2)])).toStrictEqual([undefined]);
      await undone(await one());
      expect(await driver.holderIds([send(2)])).toStrictEqual([undefined]);
    },
  },
  {
    name: 'behind names those of the ids that wait for a run a cancel is undoing, until each has a row',
    async run(driver) {
      if (driver.behind === undefined || cannotCancel(driver)) return;
      const { send, one, cancel, undone, first } = await charged(driver);
      // Waits as well, and has a row that says so.
      const later = send(9, { idempotencyKey: 'later', runAt: FAR_AHEAD });
      await driver.enqueue(later);
      const next = send(2);
      const others = [first.id, later.id, uuidV7()];
      const behind = async (ids: readonly string[]) =>
        (await driver.behind?.(next.name, ids)) ?? [];
      expect(await cancel(first.id)).toBe('ready');
      expect(await behind([next.id, ...others])).toEqual([]);
      expect((await driver.enqueue(next)).id).toBe(next.id);
      expect(await behind([...others, next.id])).toEqual([next.id]);
      expect(await behind(others)).toEqual([]);
      expect(await behind([])).toEqual([]);
      // Asked of another job's name, the same id is none of its.
      expect(await driver.behind(scope().at.name, [next.id])).toEqual([]);
      const undo = await one();
      expect(await behind([next.id])).toEqual([next.id]);
      await undone(undo);
      expect(await behind([next.id, ...others])).toEqual([]);
      expect((await one()).id).toBe(next.id);
    },
  },
];
