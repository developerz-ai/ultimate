/**
 * job — what one digest costs. The fan-out's unit is one (org, zone) group, and these assertions
 * are the two reasons it is: a delivery reads its org's post window ONCE however many members
 * read it, and one blipped send re-sends one member. The old per-member delivery re-ran that
 * window query and its own member row once per reader, which is the N+1 pinned here.
 *
 * Both jobs run over an in-memory queue, as a worker does: `send()` puts each reader's mail on it,
 * so what a delivery sent is what it queued.
 */

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { localDateIn } from '@postly/core';
import { type Ctx, ctxOf, frozenClock } from '@ultimat3/core';
import { applyFlagSnapshot } from '@ultimat3/flags';
import type { JobDriver, StepRunner, StepStore } from '@ultimat3/jobs';
import {
  memoryJobDriver as createQueue,
  memoryStepStore,
  stepRunner,
  withLimiter,
} from '@ultimat3/jobs';
import { installJobDriver } from '@ultimat3/jobs/adapter';
import { driverUnavailable, type MailMessage, sendMailJob } from '@ultimat3/mail';
import { deliverDigest, digestDeliveries } from './jobs/deliver-digest';
import { digestEnabled, sendDigest } from './jobs/send-digest';

const TINTA = '00000000-0000-4000-8000-00000000e001';
const NUBE = '00000000-0000-4000-8000-00000000e002';
const MADRID = 'Europe/Madrid';
const TOKYO = 'Asia/Tokyo';
const RUN = 'run-digest-1';
/** 09:00 in Madrid on 2026-08-13, and the slot every delivery test is FOR. */
const SLOT_AT = Date.parse('2026-08-13T07:00:00.000Z');
const LOCAL_DATE = '2026-08-13';
/** Never reached: `sends` starts at 1, so no send in the fan-out is the zeroth one. */
const NEVER = 0;

const id = (n: number): string => `00000000-0000-4000-8000-0000000020${String(n).padStart(2, '0')}`;

const member = (n: number, orgId: string, tz: string) => ({
  id: id(n),
  orgId,
  email: `member${n}@postly.example`,
  name: `Member ${n}`,
  role: 'author',
  tz,
  locale: 'en',
  theme: 'system',
  digestOptIn: true,
});

/** Four readers in Madrid, one in Tokyo — one org, two groups, two different windows. */
const TINTA_MEMBERS = [
  member(1, TINTA, MADRID),
  member(2, TINTA, MADRID),
  member(3, TINTA, MADRID),
  member(4, TINTA, MADRID),
  member(5, TINTA, TOKYO),
];

const MADRID_MEMBERS = TINTA_MEMBERS.filter((row) => row.tz === MADRID);

const summary = (slug: string) => ({
  id: `00000000-0000-4000-8000-00000000b0${slug.length}0`,
  orgId: TINTA,
  slug,
  title: `Post ${slug}`,
  excerpt: 'an excerpt',
  coverUrl: null,
  status: 'published',
  likeCount: 0,
  publishedAt: new Date(SLOT_AT - 3_600_000),
  authorId: id(1),
  // `PostSummary` carries the key `liveFeed` orders by. A feed row that omitted it made the live
  // matcher re-read the whole window on every change (#230), so it is part of the shape now.
  createdAt: new Date(SLOT_AT - 7_200_000),
  authorName: 'Ada Lovelace',
});

/** Every read the delivery makes goes through one of these three, so the count IS the statements. */
interface Reads {
  windows: { orgId: string; since: number }[];
  recipients: number;
  orgs: number;
}

const noReads = (): Reads => ({ windows: [], recipients: 0, orgs: 0 });

const contextFor = (
  reads: Reads,
  posts: readonly ReturnType<typeof summary>[],
  now?: string,
): Ctx =>
  ctxOf({
    role: 'worker',
    ...(now === undefined ? {} : { clock: frozenClock(now) }),
    services: {
      posts: {
        publishedSince: (orgId: string, since: Date) => {
          reads.windows.push({ orgId, since: since.getTime() });
          return Promise.resolve([...posts]);
        },
      },
      orgs: {
        byId: () => {
          reads.orgs += 1;
          return Promise.resolve({ id: TINTA, slug: 'tinta', name: 'Tinta' });
        },
        digestRecipients: () => {
          reads.recipients += 1;
          return Promise.resolve(TINTA_MEMBERS);
        },
        allDigestRecipients: () =>
          Promise.resolve([...TINTA_MEMBERS, member(6, NUBE, MADRID), member(7, NUBE, TOKYO)]),
      },
    },
  });

/**
 * The queue a worker runs over, and what a delivery put on it. `failOn` loses one send at a chosen
 * position in the fan-out: a failure on the FIRST member cannot tell a per-member step from one
 * step around the whole loop, since both re-send from the top, so it has to land mid-loop.
 */
let mails: MailMessage[] = [];
let failOn = NEVER;
let releaseQueue = (): void => {};
beforeEach(() => {
  const queue = createQueue();
  let sends = 0;
  mails = [];
  failOn = NEVER;
  releaseQueue = installJobDriver({
    ...queue,
    enqueue: async (request) => {
      if (request.name === sendMailJob.name) {
        sends += 1;
        if (sends === failOn) throw driverUnavailable('the queue blipped on purpose');
        mails.push(request.input as MailMessage);
      }
      return await queue.enqueue(request);
    },
  });
});
afterEach(() => releaseQueue());

const runnerOn = (store: StepStore, jobName: string): StepRunner =>
  stepRunner({ runId: RUN, jobName, store });

/** One attempt, over a store shared with the attempts before it — which is what makes it a replay. */
const deliver = (runner: StepRunner, reads: Reads, posts: readonly ReturnType<typeof summary>[]) =>
  deliverDigest.run({
    input: { orgId: TINTA, zone: MADRID, localDate: LOCAL_DATE, slotAt: SLOT_AT },
    step: runner.step,
    ctx: contextFor(reads, posts),
    attempt: 1,
    finalAttempt: false,
    progress: () => undefined,
    jobId: 'job-digest-1',
    runId: RUN,
  });

test('the fan-out belongs to no org and the delivery belongs to exactly one', () => {
  // The two halves of the digest's tenancy, asserted together because they are one decision: the
  // fan-out reads every org's members (its one cross-tenant statement is scoped in
  // `app/orgs/repo.ts`), and everything it schedules is one org's work.
  expect(sendDigest.tenantFor({ runDate: '2026-08-12' })).toBeUndefined();
  expect(
    deliverDigest.tenantFor({ orgId: TINTA, zone: MADRID, localDate: LOCAL_DATE, slotAt: SLOT_AT }),
  ).toBe(TINTA);
});

test('one window read and one member read, however many readers the group holds', async () => {
  const reads = noReads();
  const runner = runnerOn(memoryStepStore(), 'deliverDigest');
  expect(await deliver(runner, reads, [summary('raii'), summary('batching')])).toEqual({
    sent: MADRID_MEMBERS.length,
  });

  // Four readers, three statements. The old per-member delivery cost eight for the same mail.
  expect(reads.windows).toEqual([{ orgId: TINTA, since: SLOT_AT - 86_400_000 }]);
  expect(reads.recipients).toBe(1);
  expect(reads.orgs).toBe(1);

  expect(runner.usedNames()).toEqual([
    'load-posts',
    'load-org',
    'load-recipients',
    ...MADRID_MEMBERS.map((row) => `send:${row.id}`),
  ]);
  // The Tokyo member shares the org and not the window: a different group mails them.
  expect(mails.map((sent) => sent.to[0])).toEqual(MADRID_MEMBERS.map((row) => row.email));
});

test('a blip on the third member re-sends the third, not the first two', async () => {
  const store = memoryStepStore();
  const reads = noReads();
  const posts = [summary('raii')];

  failOn = 3;
  await expect(deliver(runnerOn(store, 'deliverDigest'), reads, posts)).rejects.toBeUltimateError(
    'X_MAIL_DRIVER_UNAVAILABLE',
  );
  expect(mails).toHaveLength(2); // 1 and 2 got theirs before the blip

  const retry = runnerOn(store, 'deliverDigest');
  await deliver(retry, reads, posts);

  expect(retry.replayedNames()).toEqual([
    'load-posts',
    'load-org',
    'load-recipients',
    `send:${id(1)}`,
    `send:${id(2)}`,
  ]);
  expect(mails.map((sent) => sent.to[0])).toEqual(MADRID_MEMBERS.map((row) => row.email));
  // The three reads above the loop are replayed with it, so the blip costs no statements.
  expect(reads.windows).toHaveLength(1);
  expect(reads.recipients).toBe(1);
  expect(reads.orgs).toBe(1);
});

test('the window opens at the PREVIOUS slot, which is 23 hours on a spring-forward day', async () => {
  const reads = noReads();
  const runner = runnerOn(memoryStepStore(), 'deliverDigest');
  /** 09:00 CEST on 2026-03-29 — the morning after Madrid's clocks went forward. */
  const springForward = Date.parse('2026-03-29T07:00:00.000Z');

  await deliverDigest.run({
    input: { orgId: TINTA, zone: MADRID, localDate: '2026-03-29', slotAt: springForward },
    step: runner.step,
    ctx: contextFor(reads, [summary('raii')]),
    attempt: 1,
    finalAttempt: false,
    progress: () => undefined,
    jobId: 'job-digest-dst',
    runId: RUN,
  });

  // 08:00Z is the 28th's own 09:00 slot. `slotAt - 86_400_000` is 07:00Z — an hour BEFORE it,
  // so every post published in that hour would go out in this digest and the one before it.
  expect(reads.windows).toEqual([{ orgId: TINTA, since: Date.parse('2026-03-28T08:00:00.000Z') }]);
  expect((springForward - (reads.windows[0]?.since ?? 0)) / 3_600_000).toBe(23);
});

test('the fan-out enqueues the same slots on a late attempt as on the first', async () => {
  // One install per fan-out, each undone newest first in the `finally`.
  const releases: (() => void)[] = [];

  /** One fan-out for the same occurrence, on its own queue, at a chosen worker clock. */
  const slotsAt = async (now: string, jobId: string): Promise<readonly string[]> => {
    const queue: JobDriver = createQueue();
    releases.push(installJobDriver(queue));
    await sendDigest.run({
      input: { runDate: '2026-08-12' },
      step: runnerOn(memoryStepStore(), 'sendDigest').step,
      ctx: contextFor(noReads(), [], now),
      attempt: 1,
      finalAttempt: false,
      progress: () => undefined,
      jobId,
      runId: `${RUN}-${jobId}`,
    });
    const queued = (await queue.introspect?.list({ name: deliverDigest.name, limit: 50 })) ?? [];
    return queued.map((record) => {
      const input = record.input as { zone: string; slotAt: number; localDate: string };
      return `${input.zone}@${input.slotAt}/${input.localDate}`;
    });
  };

  try {
    // Attempt 1 at 02:00Z, attempt 2 fourteen hours later — past 09:00 in Madrid, so a slot read
    // off the worker clock rolls that zone into the 13th and the groups this attempt had not
    // reached yet become a different digest from the ones already stored.
    const first = await slotsAt('2026-08-12T02:00:00.000Z', 'job-fanout-early');
    const late = await slotsAt('2026-08-12T16:00:00.000Z', 'job-fanout-late');

    expect(first).toHaveLength(4);
    expect(late).toEqual([...first]);
  } finally {
    for (const release of releases.reverse()) release();
  }
});

test('an empty window costs one statement and mails nobody', async () => {
  const reads = noReads();
  const runner = runnerOn(memoryStepStore(), 'deliverDigest');
  expect(await deliver(runner, reads, [])).toEqual({ sent: 0 });

  expect(runner.usedNames()).toEqual(['load-posts']);
  expect(reads).toEqual({
    windows: [{ orgId: TINTA, since: SLOT_AT - 86_400_000 }],
    recipients: 0,
    orgs: 0,
  });
  expect(mails).toHaveLength(0);
});

test('the ops kill switch stops the fan-out from scheduling anything', async () => {
  const queue: JobDriver = createQueue();
  const release = installJobDriver(queue);
  const runner = runnerOn(memoryStepStore(), 'sendDigest');

  applyFlagSnapshot({ [digestEnabled.key]: { default: false } });
  try {
    expect(
      await sendDigest.run({
        input: { runDate: '2026-08-12' },
        step: runner.step,
        ctx: contextFor(noReads(), []),
        attempt: 1,
        finalAttempt: false,
        progress: () => undefined,
        jobId: 'job-fanout-off',
        runId: RUN,
      }),
    ).toEqual({ runDate: '2026-08-12', groups: 0 });

    // Off means no recipient read either: the switch is checked before any step runs.
    expect(runner.usedNames()).toEqual([]);
    expect(await queue.introspect?.list({ name: deliverDigest.name, limit: 50 })).toHaveLength(0);
  } finally {
    applyFlagSnapshot({ [digestEnabled.key]: { default: true } });
    release();
  }
});

test('the idempotency key is the group, so two zones in one org are two digests', () => {
  const slot = { orgId: TINTA, localDate: LOCAL_DATE, slotAt: SLOT_AT } as const;

  expect(deliverDigest.idempotencyKeyFor({ ...slot, zone: MADRID })).toBe(
    `digest:${TINTA}:${MADRID}:${LOCAL_DATE}`,
  );
  expect(deliverDigest.idempotencyKeyFor({ ...slot, zone: TOKYO })).not.toBe(
    deliverDigest.idempotencyKeyFor({ ...slot, zone: MADRID }),
  );
});

test('the fan-out enqueues one delivery per (org, zone), each in its own step', async () => {
  const queue: JobDriver = createQueue();
  const release = installJobDriver(queue);
  const runner = runnerOn(memoryStepStore(), 'sendDigest');

  try {
    expect(
      await sendDigest.run({
        input: { runDate: '2026-08-12' },
        step: runner.step,
        ctx: contextFor(noReads(), []),
        attempt: 1,
        finalAttempt: false,
        progress: () => undefined,
        jobId: 'job-fanout-1',
        runId: RUN,
      }),
    ).toEqual({ runDate: '2026-08-12', groups: 4 });

    // Seven members, four groups, four enqueues — the fan-out is bounded by groups, not readers.
    expect(runner.usedNames()).toEqual([
      'load-recipients',
      `schedule:${TINTA}:${MADRID}`,
      `schedule:${TINTA}:${TOKYO}`,
      `schedule:${NUBE}:${MADRID}`,
      `schedule:${NUBE}:${TOKYO}`,
    ]);

    const queued = await queue.introspect?.list({ name: deliverDigest.name, limit: 50 });
    expect(queued).toHaveLength(4);
    for (const record of queued ?? []) {
      const input = record.input as { zone: string; slotAt: number; localDate: string };
      // `runAt` is when the queue may release it, `slotAt` is which digest it is — same instant
      // on the way out, and only the first of them moves when the delivery retries.
      expect(record.runAt).toBe(input.slotAt);
      expect(input.localDate).toBe(localDateIn(new Date(input.slotAt), input.zone));
    }
  } finally {
    release();
  }
});

test('a delivery past the mail vendor budget is refused before its first step', async () => {
  // The whole minute, spent by other deliveries.
  for (let start = 0; start < 600; start += 1) await withLimiter(digestDeliveries, () => undefined);
  const reads = noReads();
  const store = memoryStepStore();
  await expect(
    deliver(runnerOn(store, 'deliverDigest'), reads, [summary('raii')]),
  ).rejects.toBeUltimateError('X_RATE_LIMITED');
  // Refused AHEAD of the steps: nothing read, nothing recorded, so the deferred run replays nothing.
  expect(reads.windows).toEqual([]);
  expect(await store.list(RUN)).toEqual([]);
});

test('a delivery over a per-process store is refused, not counted ten times over', async () => {
  // A queue that keeps no leases for the fleet: ten workers would each spend a budget of their own.
  const { leases: _none, ...queue } = createQueue();
  const release = installJobDriver(queue);
  const reads = noReads();
  try {
    await expect(
      deliver(runnerOn(memoryStepStore(), 'deliverDigest'), reads, [summary('raii')]),
    ).rejects.toBeUltimateError('X_JOB_CONCURRENCY_UNENFORCEABLE');
  } finally {
    release();
  }
  expect(reads.windows).toEqual([]);
});
