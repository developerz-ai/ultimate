// A batch from its sending to the line behind it, one table over memory (`job-batch.test.ts`), Postgres
// (`.job.test.ts`) and Redis (`.live.test.ts`). The promise under each row: every job of it is sent
// once, the wait ends when the last of them has ended however it ended, and what follows is reached once.

import { afterEach, expect, test } from 'bun:test';
import { claimOf, resetJobDriver } from './driver';
import { resetJobs } from './job';
import type { BatchHarness, Part } from './job-batch-shop-fixture';
import { batchShop, HOW, LEASE_MS, MailDown, ORG } from './job-batch-shop-fixture';
import { ENQUEUE_CHUNK } from './job-enqueue-many';
import { cancelJobFor } from './job-status';

const DAY_MS = 86_400_000;

export function batches(driverName: string, harness: BatchHarness): void {
  afterEach(() => {
    resetJobs();
    resetJobDriver();
  });

  const shop = batchShop(harness);
  const counted = { failed: 0, cancelled: 0, unfinished: 0, gone: 0, failures: [] };

  test(`${driverName}: the run parks until the last job has ended, and goes on once`, async () => {
    const { sent, after, work, drain } = await shop(['a', 'b', 'b']);
    expect(await work('month')).toBe('suspended');
    expect(await work('send')).toBe('completed');
    await harness.elapse(5_000);
    expect(await work('month')).toBe('suspended');
    expect(after).toEqual([]);
    expect(await drain('send')).toEqual(['completed']);
    await harness.elapse(5_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(sent.toSorted()).toEqual(['a', 'b']);
    // Two inputs of one key are one job.
    expect(after).toEqual([{ ...counted, total: 2, completed: 2 }]);
  });

  test(`${driverName}: jobs that ended before the first look are not waited for`, async () => {
    const { world, after, work, drain } = await shop(['a', 'b']);
    world.onSent = () => drain('send');
    expect(await work('month')).toBe('completed');
    expect(after).toEqual([{ ...counted, total: 2, completed: 2 }]);
  });

  test(`${driverName}: an empty batch is over at once`, async () => {
    const { after, work } = await shop(() => []);
    expect(await work('month')).toBe('completed');
    expect(after).toEqual([{ ...counted, total: 0, completed: 0 }]);
  });

  test(`${driverName}: a crash before the sending is on record sends nothing twice, and forgets nothing`, async () => {
    let lists = 0;
    // What is still open: a job that ends takes its own part off the list, as an invoice sent does.
    const { world, sent, after, fails, work, drain } = await shop(() => {
      lists += 1;
      return lists === 1 ? ['a', 'bad', 'c'] : ['new'];
    });
    fails.add('bad');
    const died = Promise.withResolvers<void>();
    world.onSent = () => {
      died.resolve();
      return new Promise(() => undefined);
    };
    void work('month');
    await died.promise;
    // Finished: their keys answer for them no more.
    expect(await drain('send')).toHaveLength(3);
    await harness.elapse(LEASE_MS + 1);
    expect(await drain('month')).toEqual(['completed']);
    expect(lists).toBe(1);
    expect(await drain('send')).toEqual([]);
    expect(sent.filter((line) => !line.startsWith('undo')).toSorted()).toEqual(['a', 'bad', 'c']);
    expect(after).toMatchObject([{ total: 3, completed: 2, failed: 1 }]);
  });

  test(`${driverName}: a batch half sent when the store fails is the same batch on the retry`, async () => {
    const parts = Array.from({ length: ENQUEUE_CHUNK + 1 }, (_, at) => `part-${at}`);
    let lists = 0;
    const { driver, world, after, fails, work } = await shop(
      () => {
        lists += 1;
        return lists === 1 ? parts : parts.slice(500);
      },
      { timeout: '10m' },
    );
    for (const part of parts) fails.add(part);
    let chunks = 0;
    world.onChunk = async () => {
      chunks += 1;
      if (chunks === 2) throw new MailDown('the store failed over');
    };
    expect(await work('month')).toBe('retried');
    // Two of the thousand that went out end for good before the retry, and the row of one is deleted.
    await work('send');
    const [over] = (await driver.introspect?.list({ state: 'dead' })) ?? [];
    if (over !== undefined) await driver.introspect?.remove(over.id);
    await work('send');
    await harness.elapse(1);
    expect(await work('month')).toBe('suspended');
    await harness.elapse(600_001);
    expect(await work('month')).toBe('completed');
    expect(lists).toBe(1);
    const ended = over === undefined ? { failed: 2 } : { failed: 1, gone: 1 };
    expect(after).toMatchObject([{ total: parts.length, ...ended, unfinished: ENQUEUE_CHUNK - 1 }]);
  });

  /** A batch over two statements whose second fails: `held` is another caller's job, and over by the retry. */
  const heldByAnother = async (when: 'before' | 'at-the-send') => {
    const parts = ['held', ...Array.from({ length: ENQUEUE_CHUNK }, (_, at) => `part-${at}`)];
    const { driver, world, sent, after, send, work } = await shop(parts, { timeout: '10m' });
    // Due first, so that it is the one the next worker takes.
    const queue = () => send.enqueue({ part: 'held' }, { runAt: 1 });
    if (when === 'before') await queue();
    let chunks = 0;
    world.onChunk = async () => {
      chunks += 1;
      if (chunks === 1 && when === 'at-the-send') await queue();
      if (chunks === 2) throw new MailDown('the store failed over');
    };
    expect(await work('month')).toBe('retried');
    expect(await work('send')).toBe('completed');
    expect(sent).toEqual(['held']);
    await harness.elapse(1);
    expect(await work('month')).toBe('suspended');
    expect(await driver.holds?.('send', 'held', ORG)).toBe(false);
    await harness.elapse(600_001);
    expect(await work('month')).toBe('completed');
    expect(after).toMatchObject([
      { total: parts.length, completed: 1, unfinished: ENQUEUE_CHUNK, gone: 0 },
    ]);
  };

  test(`${driverName}: a job another caller had queued is not sent again when the send is retried`, () =>
    heldByAnother('before'));

  test(`${driverName}: nor is one another caller queued while the batch was being sent`, () =>
    heldByAnother('at-the-send'));

  test(`${driverName}: nor when the worker dies with the jobs queued and no answer read`, async () => {
    const { world, sent, after, send, work, drain } = await shop(['held', 'own']);
    await send.enqueue({ part: 'held' });
    const died = Promise.withResolvers<void>();
    world.onCommitted = () => {
      delete world.onCommitted;
      died.resolve();
      return new Promise(() => undefined);
    };
    void work('month');
    await died.promise;
    expect(await drain('send')).toHaveLength(2);
    await harness.elapse(LEASE_MS + 1);
    expect(await drain('month')).toEqual(['completed']);
    expect(await drain('send')).toEqual([]);
    expect(sent.toSorted()).toEqual(['held', 'own']);
    expect(after).toEqual([{ ...counted, total: 2, completed: 2 }]);
  });

  // Retention, or an operator, was there first: nothing in the queue says that the job ever was.
  for (const when of [
    'its worker died with it sent',
    'it was met by the look, and not sent',
    'its answer was lost, and the store could not say what it had',
    'its answer was lost, and the store had it only after that',
  ] as const) {
    test(`${driverName}: a job that is over and deleted by the retry is not sent again: ${when}`, async () => {
      const { driver, world, sent, after, send, work, drain } = await shop(['a', 'b']);
      const met = when === 'it was met by the look, and not sent';
      const late = when === 'its answer was lost, and the store had it only after that';
      const lost = late || when === 'its answer was lost, and the store could not say what it had';
      const died = Promise.withResolvers<void>();
      const ended: string[] = [];
      const die = () => {
        died.resolve();
        return lost
          ? Promise.reject(new MailDown('the connection was reset'))
          : new Promise(() => undefined);
      };
      if (met) ended.push((await send.enqueue({ part: 'a' })).id);
      // Before the send, or right behind it.
      if (met) world.onChunk = die;
      else if (late) world.reset = true;
      else world.onCommitted = die;
      if (lost && !late) world.unread = true;
      const first = work('month');
      if (!late) await died.promise;
      // That worker lives, and writes down what became of its attempt to a store that is back by then.
      if (lost) expect(await first).toBe('retried');
      delete world.unread;
      delete world.onChunk;
      delete world.onCommitted;
      const claims = await driver.claim({ ...HOW, limit: 9, queues: ['send'] });
      for (const claimed of claims) {
        sent.push(String((claimed.input as Part).part));
        await driver.ack(claimed.id, claimOf(claimed));
        if (!met) ended.push(claimed.id);
      }
      for (const id of ended) await harness.purge(driver, id);
      await harness.elapse(LEASE_MS + 1);
      await drain('month');
      await drain('send');
      await harness.elapse(LEASE_MS);
      await drain('month');
      expect(sent).toEqual(['a', 'b']);
      const counts = met ? { completed: 1, gone: 1 } : { completed: 0, gone: 2 };
      expect(after).toEqual([{ ...counted, total: 2, ...counts }]);
    });
  }

  test(`${driverName}: nor is one that waited behind a cancelled run, when its worker died with it sent`, async () => {
    const { driver, world, sent, after, send, work, drain } = await shop(['long']);
    const held = await send.enqueue({ part: 'long' });
    await drain('send');
    await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
    const died = Promise.withResolvers<void>();
    world.onCommitted = () => {
      died.resolve();
      return new Promise(() => undefined);
    };
    void work('month');
    await died.promise;
    delete world.onCommitted;
    // The run before it is undone, it runs, and its row is deleted, all before the retry.
    await drain('send');
    await harness.elapse(3_600_000);
    const [own] = await driver.claim({ ...HOW, queues: ['send'] });
    if (own === undefined) return expect.unreachable('the job of the batch had slept its hour');
    await driver.ack(own.id, claimOf(own));
    await harness.purge(driver, own.id);
    await drain('month');
    await drain('send');
    await harness.elapse(LEASE_MS);
    await drain('month');
    expect(sent).toEqual(['long', 'undo long', 'long']);
    expect(after).toEqual([{ ...counted, total: 1, completed: 0, gone: 1 }]);
  });

  // A key is held while its job lives and no longer, so whoever sends second, with the first one over,
  // sends a job of his own. A crash after the send is no different from a send that came that late, and
  // the wiki says so ("What can still run twice").
  for (const how of [
    'the send comes late',
    'the worker dies before it reads the answer',
  ] as const) {
    test(`${driverName}: another caller's job, queued after the look and over before the send counts, is not the batch's: ${how}`, async () => {
      const { world, sent, after, send, work, drain } = await shop(['held']);
      const died = Promise.withResolvers<void>();
      const crash = how !== 'the send comes late';
      world.onChunk = async () => {
        delete world.onChunk;
        await send.enqueue({ part: 'held' });
        if (!crash) await drain('send');
      };
      if (crash) {
        world.onCommitted = () => {
          delete world.onCommitted;
          died.resolve();
          return new Promise(() => undefined);
        };
      }
      const first = work('month');
      await (crash ? died.promise : first);
      expect(await drain('send')).toEqual(['completed']);
      await harness.elapse(LEASE_MS + 1);
      await drain('month');
      await drain('send');
      await harness.elapse(LEASE_MS);
      await drain('month');
      expect(sent).toEqual(['held', 'held']);
      expect(after).toEqual([{ ...counted, total: 1, completed: 1 }]);
    });
  }

  /** `sendMs`: how long a send takes. None where a test has stopped the clock. */
  const sentAgain = async (sendMs: number) => {
    let lists = 0;
    const { world, sent, after, fails, work, drain, retryFrom } = await shop(() => {
      lists += 1;
      return ['bad', 'ok'];
    });
    fails.add('bad');
    world.onChunk = () => harness.elapse(sendMs);
    await work('month');
    await drain('send');
    await harness.elapse(5_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toMatchObject([{ total: 2, completed: 1, failed: 1 }]);
    fails.clear();
    if (!(await retryFrom('letters:enqueue'))) return;
    await drain('month');
    expect(await drain('send')).toEqual(['completed', 'completed']);
    await harness.elapse(5_000);
    await drain('month');
    expect(lists).toBe(2);
    expect(sent.filter((part) => part === 'ok')).toHaveLength(2);
    expect(after[1]).toEqual({ ...counted, total: 2, completed: 2 });
  };

  test(`${driverName}: retried from its sending step, the batch is listed and sent again`, () =>
    sentAgain(1));

  // Kept, the wait answered for the jobs of the send before: failed ones, for new jobs that had not run.
  test(`${driverName}: and waits for the new jobs, though the wait began in the millisecond of the send`, () =>
    sentAgain(0));

  test(`${driverName}: retried from its wait, the batch asks after the jobs it sent and sends none`, async () => {
    const { driver, sent, after, fails, work, drain, retryFrom } = await shop(['bad', 'ok']);
    fails.add('bad');
    await work('month');
    await drain('send');
    await harness.elapse(5_000);
    await drain('month');
    const failed = after[0]?.failures[0]?.id ?? expect.unreachable('one had failed');
    fails.clear();
    if (driver.introspect === undefined) return;
    await driver.introspect.requeue(failed, { fromStep: 'mail' });
    await drain('send');
    await retryFrom('letters');
    await drain('month');
    expect(sent.filter((part) => part === 'ok')).toHaveLength(1);
    expect(after[1]).toEqual({ ...counted, total: 2, completed: 2 });
  });

  test(`${driverName}: the rest go on past a failure, which is named at the end`, async () => {
    const { sent, after, fails, work, drain } = await shop(['bad', 'too', 'long', 'ok']);
    fails.add('bad');
    expect(await work('month')).toBe('suspended');
    await drain('send');
    await harness.elapse(5_000);
    expect(await work('month')).toBe('suspended');
    expect(sent).toContain('undo bad');

    await harness.elapse(DAY_MS);
    await drain('month');
    expect(after).toEqual([]);
    await drain('send');
    await harness.elapse(DAY_MS);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toMatchObject([{ total: 4, failed: 1, completed: 3, unfinished: 0 }]);
    expect(after[0]?.failures).toMatchObject([{ key: 'bad', state: 'dead' }]);
    expect(after[0]?.failures[0]?.error).toContain('bad: smtp down');
  });

  test(`${driverName}: a cancelled job has ended, and one another caller queued is awaited too`, async () => {
    const { driver, after, send, work, drain } = await shop(['a', 'long']);
    // Live under the same key before the batch: deduped onto it.
    const held = await send.enqueue({ part: 'long' });
    await drain('send');
    expect(await work('month')).toBe('suspended');
    await drain('send');
    await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
    await drain('send');
    await harness.elapse(5_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toMatchObject([
      { total: 2, completed: 1, cancelled: 1, failures: [{ id: held.id, state: 'cancelled' }] },
    ]);
  });

  test(`${driverName}: a job that waits for a cancelled run to be undone is not missed`, async () => {
    const { driver, sent, after, send, work, drain } = await shop(['long']);
    const held = await send.enqueue({ part: 'long' });
    await drain('send');
    await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
    // No row yet for the job of the batch: the run before it has its undo to do.
    expect(await work('month')).toBe('suspended');
    expect(after).toEqual([]);
    await drain('send');
    expect(sent).toEqual(['long', 'undo long', 'long']);
    await harness.elapse(2 * 3_600_000);
    await drain('send');
    await harness.elapse(3_600_000);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toEqual([{ ...counted, total: 1, completed: 1 }]);
  });

  test(`${driverName}: it is waited for as long as that takes, and no longer once it was dropped`, async () => {
    for (const dropped of [false, true]) {
      const { driver, sent, after, send, work, drain } = await shop(['long']);
      // Only an operator deletes a row, and Redis has none.
      if (dropped && driver.introspect === undefined) return;
      const held = await send.enqueue({ part: 'long' });
      await drain('send');
      await cancelJobFor(driver, { jobId: held.id, tenantId: ORG });
      expect(await work('month')).toBe('suspended');
      // Nobody works that queue for two days.
      await harness.elapse(2 * DAY_MS);
      expect(await work('month')).toBe('suspended');
      if (dropped) await driver.introspect?.remove(held.id);
      await drain('send');
      expect(sent).toEqual(dropped ? ['long'] : ['long', 'undo long', 'long']);
      await harness.elapse(2 * 3_600_000);
      await drain('send');
      await harness.elapse(3_600_000);
      expect(await drain('month')).toEqual(['completed']);
      const end = dropped ? { completed: 0, gone: 1 } : { completed: 1 };
      expect(after).toEqual([{ ...counted, total: 1, ...end }]);
      resetJobs();
      resetJobDriver();
    }
  });

  test(`${driverName}: past its timeout the batch answers with the rest unfinished`, async () => {
    const { after, work, drain } = await shop(['a', 'long'], { timeout: '10m' });
    expect(await work('month')).toBe('suspended');
    await drain('send');
    await harness.elapse(600_001);
    expect(await drain('month')).toEqual(['completed']);
    expect(after).toEqual([{ ...counted, total: 2, completed: 1, unfinished: 1 }]);
  });
}
