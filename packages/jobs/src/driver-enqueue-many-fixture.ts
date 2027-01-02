// What `JobDriver.enqueueMany` answers, written once and run on both drivers: memory
// (`driver-parity-enqueue-many.test.ts`) and Postgres (`enqueue-many.job.test.ts`). Every scenario
// holds the batch to what `enqueue` would have answered each request, in request order.

import { expect, test } from 'bun:test';
import { UltimateError, uuidV7 } from '@ultimat3/core';
import type { ClaimedJob, EnqueueRequest, EnqueueResult, JobDriver, JobRecord } from './driver';
import { claimOf } from './driver';
import { cancelJobFor } from './job-status';
import { OWES_UNDO } from './steps-owed';
import type { StepFence, StepRecord } from './steps-store';

const request = (key: string, extra: Partial<EnqueueRequest> = {}): EnqueueRequest => ({
  name: 'enqueue-many-parity',
  queue: 'default',
  input: { key },
  idempotencyKey: key,
  maxAttempts: 1,
  ...extra,
});

const ORG = 'org-a';

const claimed = async (driver: JobDriver, queue: string): Promise<ClaimedJob> => {
  const how = { queues: [queue], limit: 1, visibilityTimeoutMs: 60_000, workerId: 'w' };
  const [row] = await driver.claim(how);
  return row ?? expect.unreachable(`a job of "${queue}" was due`);
};

/** A job at work under its claim, with the list it sends from on record; `sent` is a batch of it. */
async function sending(driver: JobDriver) {
  await driver.enqueue(request('sender', { queue: 'senders' }));
  const sender = await claimed(driver, 'senders');
  const by: StepFence = { job: sender.name, jobId: sender.id, ...claimOf(sender) };
  const began: StepRecord = {
    ...{ runId: sender.runId, name: 'send', status: 'started', startedAt: 1, attempts: 0 },
  };
  await driver.steps.put({ ...began, output: 'list' }, by);
  const put: string[] = [];
  const sent = (
    keys: readonly string[],
    output: string,
    {
      as = by,
      via = driver,
      ...extra
    }: { as?: StepFence; via?: JobDriver } & Partial<EnqueueRequest> = {},
  ) =>
    via.enqueueMany(
      keys.map((key) => request(key, { id: uuidV7(), ...extra })),
      { step: { ...began, output }, by: as, recorded: () => void put.push(output) },
    );
  const output = async () => (await driver.steps.get(sender.runId, 'send'))?.output;
  return { by, began, put, sent, output };
}

/** Another's job of this key, in a queue of its own, whose run a cancel is undoing. */
async function beingUndone(driver: JobDriver, key: string) {
  const queue = `undone-${key}`;
  await driver.enqueue(request(key, { queue, tenantId: ORG, maxAttempts: 9 }));
  const held = await claimed(driver, queue);
  const charge = { runId: held.runId, name: 'charge', status: 'completed' } as const;
  await driver.steps.put({ ...charge, startedAt: 1, attempts: 1, event: OWES_UNDO });
  await driver.nack(held.id, { ...claimOf(held), delayMs: 0, error: 'carrier down' });
  expect(await cancelJobFor(driver, { jobId: held.id, tenantId: ORG })).toBeDefined();
  return { queue, id: held.id };
}

const byId = (one: { readonly id: string }, other: { readonly id: string }): number =>
  one.id < other.id ? -1 : 1;

const many = async (driver: JobDriver, requests: readonly EnqueueRequest[]) =>
  driver.enqueueMany(requests);

export type StoredRow = Pick<JobRecord, 'input' | 'state' | 'runAt'>;

/** What a scenario needs of a store beyond the driver: Redis has no `introspect` to read with. */
export interface EnqueueManyHarness {
  /** An EMPTY store's driver. */
  fresh(): Promise<JobDriver>;
  /** The instant the STORE reads as now: a `runAt` past it is delayed. */
  now(): Promise<number>;
  /** One row by id — the three fields a scenario reads — or `undefined`. */
  row(driver: JobDriver, id: string): Promise<StoredRow | undefined>;
  /** How many rows the store holds. */
  count(driver: JobDriver): Promise<number>;
  /**
   * `driver` from a process of its own, for one batch: `meanwhile` is what others do once the store has given
   * that batch its first answer, before the sender has read it.
   */
  interrupted(driver: JobDriver, meanwhile: () => Promise<void>): JobDriver;
}

/** A store's own `send`, with `meanwhile` behind its first answer. */
export function behindFirst<A extends readonly unknown[], R>(
  send: (...args: A) => Promise<R>,
  meanwhile: () => Promise<void>,
): (...args: A) => Promise<R> {
  let answered = false;
  return async (...args) => {
    const answer = await send(...args);
    if (!answered) {
      answered = true;
      await meanwhile();
    }
    return answer;
  };
}

/** The harness every driver with `introspect` shares; Redis builds its own over its keys. */
export const introspectedHarness = (
  fresh: () => Promise<JobDriver>,
  now: () => Promise<number>,
  interrupted: EnqueueManyHarness['interrupted'],
): EnqueueManyHarness => ({
  fresh,
  now,
  interrupted,
  row: async (driver, id) => driver.introspect?.job(id),
  count: async (driver) => (await driver.introspect?.list())?.length ?? Number.NaN,
});

export function driverEnqueueManyScenarios(label: string, harness: EnqueueManyHarness): void {
  const { fresh } = harness;
  test(`${label}: rows land in request order with their own input`, async () => {
    const driver = await fresh();
    const results = await many(driver, [request('a'), request('b'), request('c')]);
    const inputs = await Promise.all(
      results.map(async (result) => (await harness.row(driver, result.id))?.input),
    );
    expect(inputs).toEqual([{ key: 'a' }, { key: 'b' }, { key: 'c' }]);
    expect(results.map((result) => result.deduped)).toEqual([false, false, false]);
  });

  test(`${label}: a key twice in one batch is one job, the second deduped onto the first`, async () => {
    const driver = await fresh();
    const [first, second] = await many(driver, [request('a'), request('a')]);
    expect(second).toEqual({ id: first?.id ?? '', runId: first?.runId ?? '', deduped: true });
    expect(await harness.count(driver)).toBe(1);
  });

  test(`${label}: a key a live job holds answers that job; another tenant's does not`, async () => {
    const driver = await fresh();
    const live = await driver.enqueue(request('a'));
    const [held, other] = await many(driver, [request('a'), request('a', { tenantId: 'org-2' })]);
    expect(held).toEqual({ ...live, deduped: true });
    expect(other?.deduped).toBe(false);
  });

  // One answer on every driver, BEFORE any row: a batch that refused a duplicate would leave the
  // rows after the conflict behind on Postgres and not on a loop. Nothing lands, either side of it.
  test(`${label}: onConflict 'error' in a batch is refused up front, and nothing lands`, async () => {
    const driver = await fresh();
    const outcome = await many(driver, [
      request('a'),
      request('b', { onConflict: 'error' }),
      request('c'),
    ]).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(UltimateError);
    expect((outcome as UltimateError).code).toBe('X_INVARIANT');
    expect(await harness.count(driver)).toBe(0);
  });

  test(`${label}: a stated id and runId land; a future runAt is delayed`, async () => {
    const driver = await fresh();
    const id = uuidV7();
    const runId = uuidV7();
    const [made] = await many(driver, [
      request('a', { id, runId, runAt: (await harness.now()) + 60_000 }),
    ]);
    expect(made).toEqual({ id, runId, deduped: false });
    expect((await harness.row(driver, id))?.state).toBe('delayed');
    const [again] = await many(driver, [request('b', { id, runId })]);
    expect(again).toEqual({ id, runId, deduped: true });
  });

  // `runAt` is epoch ms, and a caller's `now + Math.random() * 1000` is a fraction: the single
  // enqueue takes it, so the batch must too, and store the same instant for it.
  test(`${label}: a fractional runAt lands as the single enqueue lands it`, async () => {
    const driver = await fresh();
    const runAt = (await harness.now()) + 60_000.5;
    const single = await driver.enqueue(request('one', { runAt }));
    const [batched] = await many(driver, [request('many', { runAt })]);
    const one = await harness.row(driver, single.id);
    const other = await harness.row(driver, batched?.id ?? '');
    expect(other?.state).toBe('delayed');
    expect(other?.runAt).toBe(one?.runAt ?? Number.NaN);
  });

  // The row an enqueue would answer, asked before it is one: a batch puts it on record first.
  test(`${label}: holderIds names the row each request would meet, and adds none`, async () => {
    const driver = await fresh();
    const [over, live] = await many(driver, [
      request('over', { tenantId: 'org-a' }),
      request('live'),
    ]);
    const how = { queues: ['default'], limit: 1, visibilityTimeoutMs: 60_000, workerId: 'w' };
    const [claimed] = await driver.claim(how);
    expect(claimed?.id).toBe(over?.id ?? '');
    await driver.ack(claimed?.id ?? '', claimOf(claimed ?? expect.unreachable('one was due')));
    const asked = [
      request('live', { id: uuidV7() }),
      // Its key is free again, and its own id names it for good.
      request('over', { id: uuidV7(), tenantId: 'org-a' }),
      request('over', { id: over?.id ?? '', tenantId: 'org-a' }),
      request('live', { tenantId: 'org-a' }),
      request('new'),
    ];
    expect(await driver.holderIds?.(asked)).toEqual([
      ...[live?.id, undefined, over?.id],
      ...[undefined, undefined],
    ]);
    expect(await driver.holderIds?.([])).toEqual([]);
    expect(await harness.count(driver)).toBe(2);
  });

  // What a batch of jobs sends by: a worker dies between two writes, and never inside one.
  test(`${label}: a step put along is there with the rows, and only under its claim`, async () => {
    const driver = await fresh();
    const { by, put, sent, output } = await sending(driver);

    expect((await sent(['a', 'b'], 'a and b')).map((one) => one.deduped)).toEqual([false, false]);
    expect([put, await output()]).toEqual([['a and b'], 'a and b']);
    // One of them met a row: whose, the sender learns from the answer, and puts it down itself.
    expect((await sent(['b', 'c'], 'b and c')).map((one) => one.deduped)).toEqual([true, false]);
    expect([put, await output()]).toEqual([['a and b'], 'a and b']);
    expect((await sent(['a', 'b'], 'again')).map((one) => one.deduped)).toEqual([true, true]);
    expect([put, await output()]).toEqual([['a and b'], 'a and b']);

    const refused = await sent(['d'], 'd', { as: { ...by, claim: by.claim + 1 } }).catch(
      (thrown) => thrown,
    );
    expect((refused as UltimateError).code).toBe('X_JOB_LEASE_LOST');
    expect([put, await output()]).toEqual([['a and b'], 'a and b']);
    expect(await harness.count(driver)).toBe(4);
  });

  test(`${label}: a claim that goes while its batch is on the way parts no job from the step`, async () => {
    const driver = await fresh();
    const { by, put, sent, output } = await sending(driver);
    const via = harness.interrupted(
      driver,
      async () => void expect(await driver.ack(by.jobId, by)).toBe(true),
    );
    const answers = await sent(['a', 'b', 'c'], 'all of them', { via });
    expect(answers.map((one) => one.deduped)).toEqual([false, false, false]);
    expect([put, await output()]).toEqual([['all of them'], 'all of them']);
    expect(await harness.count(driver)).toBe(4);
  });

  // The attempt may have given the step up, at its ceiling, with the claim still its own.
  test(`${label}: nor does a failure recorded on the step while its batch was on the way`, async () => {
    const driver = await fresh();
    const { by, began, put, sent, output } = await sending(driver);
    await driver.steps.put({ ...began, status: 'failed', attempts: 1, output: 'list' }, by);
    expect(await sent(['a'], 'a')).toMatchObject([{ deduped: false }]);
    expect([put, await output()]).toEqual([['a'], 'a']);
    expect(await harness.count(driver)).toBe(2);
  });

  const OVER = {
    'has ended': async (driver: JobDriver, held: ClaimedJob) => {
      expect(await driver.ack(held.id, claimOf(held))).toBe(true);
    },
    'is being undone': async (driver: JobDriver, held: ClaimedJob) => {
      expect(await cancelJobFor(driver, { jobId: held.id, tenantId: ORG })).toBeDefined();
    },
  };
  for (const [how, over] of Object.entries(OVER)) {
    for (const claim of ['held', 'gone'] as const) {
      test(`${label}: a batch met another's job, which ${how} before the sender asks whose it is, its claim ${claim}`, async () => {
        const driver = await fresh();
        const { by, put, sent, output } = await sending(driver);
        await driver.enqueue(request('met', { queue: 'others', tenantId: ORG }));
        const other = await claimed(driver, 'others');
        const charge = { runId: other.runId, name: 'charge', status: 'completed' } as const;
        await driver.steps.put({ ...charge, startedAt: 1, attempts: 1, event: OWES_UNDO });
        const via = harness.interrupted(driver, async () => {
          await over(driver, other);
          if (claim === 'gone') expect(await driver.ack(by.jobId, by)).toBe(true);
        });
        const said = await sent(['met', 'own'], 'both', { via, tenantId: ORG }).catch(
          (thrown: unknown) => thrown,
        );

        // Put by the sender, which alone knows from the answer whose job it was.
        expect([put, await output()]).toEqual([[], 'list']);
        const answers = Array.isArray(said) ? (said as readonly EnqueueResult[]) : [];
        const ids = [other.id, ...answers.map((one) => one.id)];
        const waiting = (await driver.behind?.('enqueue-many-parity', ids)) ?? [];
        const added = (await harness.count(driver)) + waiting.length;
        if (claim === 'gone') {
          // The store that says whose job it was in its first answer is not asked again.
          if (answers.length === 0) expect((said as UltimateError).code).toBe('X_JOB_LEASE_LOST');
          else expect(answers[0]).toMatchObject({ id: other.id, deduped: true });
          expect(added).toBe(3);
        } else {
          expect(answers).toHaveLength(2);
          expect(added).toBe(2 + answers.filter((one) => !one.deduped).length);
        }
      });
    }
  }

  // was: "${label}: a batch with a job behind a run being undone is one write with its step, on Postgres two"
  test(`${label}: a batch with a job behind a run being undone is one write with its step`, async () => {
    const driver = await fresh();
    const { put, sent, output } = await sending(driver);
    await beingUndone(driver, 'met');
    const answers = await sent(['met', 'own'], 'both', { tenantId: ORG });
    expect(answers.map((one) => one.deduped)).toEqual([false, false]);
    // Under its own id, as a run and as a job: what the step says of it has to hold once it has started.
    expect(answers.map((one) => one.id === one.runId)).toEqual([true, false]);
    expect(await driver.behind?.('enqueue-many-parity', [answers[0]?.id ?? ''])).toHaveLength(1);
    expect([put, await output()]).toEqual([['both'], 'both']);
  });

  test(`${label}: two such jobs in one batch are still one write, and each starts as it was sent`, async () => {
    const driver = await fresh();
    const { put, sent, output } = await sending(driver);
    const undone = [await beingUndone(driver, 'b'), await beingUndone(driver, 'a')];
    const answers = await sent(['a', 'own', 'b'], 'three', { tenantId: ORG, queue: 'next' });
    expect([put, await output()]).toEqual([['three'], 'three']);
    for (const { queue, id } of undone) {
      const undo = await claimed(driver, queue);
      const back = { runId: undo.runId, name: 'compensate:charge', status: 'completed' } as const;
      await driver.steps.put({ ...back, startedAt: 2, attempts: 1 });
      expect(await cancelJobFor(driver, { jobId: id, tenantId: ORG })).toBeDefined();
    }
    const how = { queues: ['next'], limit: 9, visibilityTimeoutMs: 60_000, workerId: 'w' };
    const started = (await driver.claim(how)).map(({ id, runId, input }) => ({ id, runId, input }));
    const said = answers.map(({ id, runId }, at) => ({
      ...{ id, runId },
      input: { key: ['a', 'own', 'b'][at] },
    }));
    expect(started.toSorted(byId)).toEqual(said.toSorted(byId));
  });

  // Whose job the sender waits for is another's id, which the statement cannot put in the step for it.
  test(`${label}: behind that run, with another's job waiting there already, the sender puts its step itself`, async () => {
    const driver = await fresh();
    const { put, sent, output } = await sending(driver);
    await beingUndone(driver, 'met');
    const waits = await driver.enqueue(request('met', { id: uuidV7(), tenantId: ORG }));
    expect(waits.deduped).toBe(false);
    const answers = await sent(['met', 'own'], 'both', { tenantId: ORG });
    expect(answers).toMatchObject([{ id: waits.id, deduped: true }, { deduped: false }]);
    expect([put, await output()]).toEqual([[], 'list']);
  });

  test(`${label}: an empty batch answers []`, async () => {
    const driver = await fresh();
    expect(await many(driver, [])).toEqual([]);
  });

  test(`${label}: an empty batch puts no step along, its claim held or gone`, async () => {
    const driver = await fresh();
    const { by, put, sent, output } = await sending(driver);
    expect(await sent([], 'nothing')).toEqual([]);
    expect([put, await output()]).toEqual([[], 'list']);
    expect(await sent([], 'nothing', { as: { ...by, claim: by.claim + 1 } })).toEqual([]);
    expect([put, await output()]).toEqual([[], 'list']);
  });
}
