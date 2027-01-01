// When each channel fires. One agenda, ordered by time: a delivery at its own `wait`, a digest at
// the end of its window, and neither holds the other back. And a run an earlier version parked,
// from the steps it really wrote, ends with every channel reached once.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  executeJob,
  LeaseLostError,
  memoryJobDriver,
  memoryStepStore,
  resetJobs,
} from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { NotifyChannel } from './channel';
import { deliveryChannel } from './channel';
import { memoryDigestStore } from './digest';
import { memoryDeliveryLedger } from './ledger';
import { notifier } from './notifier';
import type { Driver, TestParams } from './notify-fixture';
import { driver, RUN_ID, START } from './notify-fixture';
import type { ChannelDelivery } from './plan';
import { NotifyPushProviderRefusedError } from './push-errors';

const POST = '00000000-0000-7000-8000-00000000beef';
const ANA = { params: { postId: POST }, recipients: [{ id: 'ana' }] };
const MINUTE = 60_000;

// A foreign failure handed to the subject: test input, never its verdict.
const PROVIDER_503 = new RangeError('provider 503');
/** A refusal whose code says no retry changes it. */
const REFUSED = new NotifyPushProviderRefusedError({ provider: 'apns', status: 403, reason: 'x' });

beforeEach(() => resetJobs());
afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

const handleOf = (
  name: string,
  deliver: readonly [ChannelDelivery<TestParams>, ...ChannelDelivery<TestParams>[]],
) =>
  notifier<TestParams>({
    name,
    input: t.object({ postId: t.uuid }),
    tenant: 'none',
    key: (input) => `${name}:${input.postId}`,
    deliver,
  });

/** Channels that write down who got how many events, and how many minutes after the event. */
function timed(
  run: Driver,
  failing: ReadonlySet<string> = new Set(),
  thrown: unknown = PROVIDER_503,
) {
  const sent: string[] = [];
  const channel = (name: string): NotifyChannel<TestParams> =>
    deliveryChannel<TestParams>(name, ({ recipient, batch }) => {
      if (failing.has(name)) throw thrown;
      const minutes = (run.clock.now().getTime() - START) / MINUTE;
      sent.push(`${name}>${recipient.id}x${String(batch.length)}@${String(minutes)}m`);
    });
  return { sent, channel };
}

describe('unit · a digest window holds back no other channel', () => {
  type Channel = (name: string) => NotifyChannel<TestParams>;
  type Deliver = [ChannelDelivery<TestParams>, ...ChannelDelivery<TestParams>[]];
  const cases: readonly (readonly [string, (channel: Channel) => Deliver, readonly string[]])[] = [
    [
      'a channel with no wait beside it fires now',
      (channel) => [
        { channel: channel('email'), digest: { window: '1h' } },
        { channel: channel('inApp') },
      ],
      ['inApp>anax1@0m', 'email>anax1@60m'],
    ],
    [
      'a wait shorter than the window ends first',
      (channel) => [
        { channel: channel('inApp') },
        { channel: channel('email'), digest: { window: '1h' } },
        { channel: channel('push'), wait: '5m' },
      ],
      ['inApp>anax1@0m', 'push>anax1@5m', 'email>anax1@60m'],
    ],
    [
      'a wait longer than the window is still measured from the event',
      (channel) => [
        { channel: channel('email'), digest: { window: '1h' } },
        { channel: channel('sms'), wait: '2h' },
      ],
      ['email>anax1@60m', 'sms>anax1@120m'],
    ],
    [
      'two windows close each at its own end',
      (channel) => [
        { channel: channel('email'), digest: { window: '1h' } },
        { channel: channel('push'), digest: { window: '15m' } },
      ],
      ['push>anax1@15m', 'email>anax1@60m'],
    ],
    [
      'a window that opens after a wait ends a window later',
      (channel) => [
        { channel: channel('email'), wait: '10m', digest: { window: '1h' } },
        { channel: channel('sms'), wait: '30m' },
      ],
      ['sms>anax1@30m', 'email>anax1@70m'],
    ],
  ];

  test.each(cases)('%s', async (what, deliver, expected) => {
    installNotifyStores({ digest: memoryDigestStore() });
    const run = driver();
    const { sent, channel } = timed(run);
    const handle = handleOf(`agenda.${what.replaceAll(/\W+/g, '-')}`, deliver(channel));

    const report = await run.finish(handle, ANA);

    expect(sent).toEqual([...expected]);
    expect(report).toMatchObject({ delivered: expected.length, replayed: 0 });
    // Every sleep the run took is over: a finished run shows no step still asleep.
    const steps = await run.store.list(RUN_ID);
    expect(steps.filter((step) => step.status !== 'completed')).toEqual([]);
  });
});

describe('unit · a window this run owns outlives another channel’s last failure', () => {
  const failing = (
    name: string,
    broken: ReadonlySet<string>,
    thrown: unknown = PROVIDER_503,
    signal?: AbortSignal,
  ) => {
    const digest = memoryDigestStore();
    installNotifyStores({ digest });
    const run = driver({ signal });
    const { sent, channel } = timed(run, broken, thrown);
    const handle = handleOf(name, [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('sms') },
    ]);
    return { digest, run, sent, handle };
  };

  test('the last attempt flushes the window, then fails with what failed', async () => {
    const { digest, run, sent, handle } = failing('agenda.last', new Set(['sms']));
    // Not the last: the failure goes to the retry policy at once, the window still open.
    await expect(run.once(handle, ANA)).rejects.toBeUltimateError('X_NOTIFY_DELIVERY_FAILED');
    expect(digest.open).toBe(1);

    expect(await run.once(handle, ANA, { finalAttempt: true })).toBeUndefined();
    await expect(run.once(handle, ANA, { finalAttempt: true })).rejects.toBeUltimateError(
      'X_NOTIFY_DELIVERY_FAILED',
    );
    // What others put in the window went out: this run was the only one that would ever close it.
    expect(sent).toEqual(['email>anax1@60m']);
    expect(digest.open).toBe(0);
  });

  test('a refusal no retry can change ends the run too: the window is flushed on the first attempt', async () => {
    const { digest, run, sent, handle } = failing('agenda.terminal', new Set(['sms']), REFUSED);

    expect(await run.once(handle, ANA)).toBeUndefined();
    await expect(run.once(handle, ANA)).rejects.toMatchObject({ retry: 'terminal' });
    expect(sent).toEqual(['email>anax1@60m']);
    expect(digest.open).toBe(0);
  });

  test('a failure while the worker drains is thrown at once: the run goes back, its window open', async () => {
    const drain = AbortSignal.abort();
    const { digest, run, sent, handle } = failing('agenda.drain', new Set(['sms']), REFUSED, drain);

    await expect(run.once(handle, ANA, { finalAttempt: true })).rejects.toBeUltimateError(
      'X_NOTIFY_DELIVERY_FAILED',
    );
    expect(sent).toEqual([]);
    expect(digest.open).toBe(1);
  });

  test('a channel that recovers while the window is open is a run that succeeded', async () => {
    const broken = new Set(['sms']);
    const { run, sent, handle } = failing('agenda.recovers', broken);

    expect(await run.once(handle, ANA, { finalAttempt: true })).toBeUndefined();
    broken.clear();
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 2 });
    expect(sent).toEqual(['sms>anax1@60m', 'email>anax1@60m']);
  });

  test('a run another worker took back flushes nothing: its windows are that worker’s', async () => {
    const digest = memoryDigestStore();
    installNotifyStores({ digest });
    const steps = memoryStepStore();
    const run = driver({
      store: {
        ...steps,
        put: (record, by) =>
          record.name.startsWith('deliver:sms')
            ? Promise.reject(new LeaseLostError({ job: 'agenda.lease', jobId: 'job-notify-1' }))
            : steps.put(record, by),
      },
    });
    const { channel } = timed(run);
    const handle = handleOf('agenda.lease', [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('sms') },
    ]);
    await expect(run.once(handle, ANA, { finalAttempt: true })).rejects.toBeUltimateError(
      'X_JOB_LEASE_LOST',
    );
    expect(digest.open).toBe(1);
  });

  test('with no window owed, the last failure is thrown where it happened', async () => {
    installNotifyStores({});
    const run = driver();
    const { sent, channel } = timed(run, new Set(['sms']));
    const handle = handleOf('agenda.no-window', [
      { channel: channel('sms') },
      { channel: channel('push'), wait: '5m' },
    ]);
    await expect(run.once(handle, ANA, { finalAttempt: true })).rejects.toBeUltimateError(
      'X_NOTIFY_DELIVERY_FAILED',
    );
    expect(sent).toEqual([]);
  });
});

// An expired APNs key, or a provider that is down: every notification it was the first channel of reached
// no inbox either, until the key was renewed or, for good, once the attempts ran out.
describe('unit · one channel’s failure holds back no other that is due', () => {
  const beside = (name: string, broken: ReadonlySet<string>, thrown?: unknown) => {
    installNotifyStores({ ledger: memoryDeliveryLedger() });
    const run = driver();
    const { sent, channel } = timed(run, broken, thrown);
    const handle = handleOf(name, [
      { channel: channel('push') },
      { channel: channel('inApp') },
      { channel: channel('email'), wait: '5m' },
    ]);
    return { run, sent, handle };
  };

  test('refused for good, it fails the run once the others that are due went out', async () => {
    const { run, sent, handle } = beside('due.refused', new Set(['push']), REFUSED);
    await expect(run.once(handle, ANA)).rejects.toMatchObject({ retry: 'terminal' });
    // What was still to wait for is not waited for: the run is over.
    expect(sent).toEqual(['inApp>anax1@0m']);
  });

  test('down, it is retried alone: the others went out on the first attempt, once', async () => {
    const broken = new Set(['push']);
    const { run, sent, handle } = beside('due.down', broken);
    const failed = { code: 'X_NOTIFY_DELIVERY_FAILED' };
    await expect(run.once(handle, ANA)).rejects.toMatchObject(failed);
    expect(sent).toEqual(['inApp>anax1@0m']);
    // By the next attempt the wait of a later channel is over as well.
    run.clock.advance(10 * MINUTE);
    await expect(run.once(handle, ANA)).rejects.toMatchObject(failed);
    expect(sent).toEqual(['inApp>anax1@0m', 'email>anax1@10m']);
    broken.clear();
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 3, replayed: 0 });
    expect(sent).toEqual(['inApp>anax1@0m', 'email>anax1@10m', 'push>anax1@10m']);
  });

  // Through the queue, as a worker runs it: a park hands the run back uncounted, so the provider that is
  // down was asked once more in the same attempt, and what was due waited for another claim.
  test('on a retry, what came due meanwhile goes out in that attempt: the run is not parked for it', async () => {
    const { run, sent, handle } = beside('due.queued', new Set(['push']));
    const { clock, ctx } = run;
    const queue = memoryJobDriver({ clock });
    await queue.enqueue({
      ...{ name: handle.name, queue: 'default', input: ANA, idempotencyKey: 'k', maxAttempts: 3 },
    });
    const attempt = async () => {
      const [claimed] = await queue.claim({
        ...{ queues: ['default'], limit: 1, visibilityTimeoutMs: MINUTE, workerId: 'w' },
      });
      if (claimed === undefined) return expect.unreachable('the run was due');
      return (await executeJob({ driver: queue, claimed, handle, ctx, clock })).outcome;
    };
    expect(await attempt()).toBe('retried');
    expect(sent).toEqual(['inApp>anax1@0m']);
    clock.advance(10 * MINUTE);
    expect(await attempt()).toBe('retried');
    expect(sent).toEqual(['inApp>anax1@0m', 'email>anax1@10m']);
  });

  test('a failure a retry may mend goes to the retry, whatever was refused before it', async () => {
    installNotifyStores({ ledger: memoryDeliveryLedger() });
    const run = driver();
    const { channel } = timed(run, new Set(['push']), REFUSED);
    const { channel: down } = timed(run, new Set(['inApp']));
    const handle = handleOf('due.both', [{ channel: channel('push') }, { channel: down('inApp') }]);
    const failure = await run.once(handle, ANA).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'X_NOTIFY_DELIVERY_FAILED' });
    expect(failure).not.toMatchObject({ retry: 'terminal' });
  });

  test('a worker that drains, or lost the run, starts no other channel', async () => {
    const signal = AbortSignal.abort();
    installNotifyStores({ ledger: memoryDeliveryLedger() });
    const run = driver({ signal });
    const { sent, channel } = timed(run, new Set(['push']));
    const handle = handleOf('due.drain', [
      { channel: channel('push') },
      { channel: channel('inApp') },
    ]);
    await expect(run.once(handle, ANA)).rejects.toBeUltimateError('X_NOTIFY_DELIVERY_FAILED');
    expect(sent).toEqual([]);
  });
});

/**
 * A step as 33.2.0 stored it, times in minutes after the event. The histories below were read off
 * that version's own runs, parked where each test says.
 */
interface Stored {
  readonly name: string;
  readonly at: number;
  readonly status?: 'completed' | 'sleeping' | 'failed';
  readonly output?: unknown;
  readonly wakeAt?: number;
}

const EMAIL_APPENDED: readonly Stored[] = [
  { name: 'open', at: 0, output: { at: START, recipients: [{ id: 'ana' }] } },
  {
    name: 'digest-allowed:email:chunk-0',
    at: 0,
    output: { ids: ['ana'], skipped: 0, suppressed: 0 },
  },
  { name: 'digest:email:ana', at: 0, output: { endsAt: START + 60 * MINUTE, opened: true } },
  { name: 'digest-wait:email', at: 0, status: 'sleeping', wakeAt: 60 },
];
const emailFlushed = (name: string): readonly Stored[] => [
  ...EMAIL_APPENDED,
  {
    name: 'digest-drain:email:ana',
    at: 60,
    output: [
      {
        at: new Date(START).toISOString(),
        key: `${name}:${POST}`,
        params: ANA.params,
        notifier: name,
      },
    ],
  },
  {
    name: 'digest-send:email:audience-0',
    at: 60,
    output: { delivered: 1, replayed: 0, skipped: 0, suppressed: 0 },
  },
];

describe('unit · a run 33.2.0 parked finishes with every channel reached once', () => {
  /** The stores as that run left them, its clock at `minute`: the instant the worker claims it. */
  const parked = async (
    name: string,
    history: readonly Stored[],
    minute: number,
    windows: readonly { readonly channel: string; readonly opened: number; readonly ms: number }[],
  ) => {
    const store = memoryStepStore();
    for (const { name: step, at, status = 'completed', output, wakeAt } of history) {
      const startedAt = START + at * MINUTE;
      await store.put({
        runId: RUN_ID,
        name: step,
        status,
        startedAt,
        attempts: 1,
        ...(output === undefined ? {} : { output }),
        ...(status === 'completed' ? { completedAt: startedAt } : {}),
        ...(wakeAt === undefined ? {} : { wakeAt: START + wakeAt * MINUTE }),
      });
    }
    const digest = memoryDigestStore();
    for (const { channel, opened, ms } of windows) {
      const now = new Date(START + opened * MINUTE);
      await digest.append({
        slot: { recipient: 'ana', notifier: name, channel, group: name },
        event: { notifier: name, key: `${name}:${POST}`, params: ANA.params, at: new Date(START) },
        windowMs: ms,
        now,
        appender: `${RUN_ID}:ana`,
      });
    }
    installNotifyStores({ digest });
    const run = driver({ store });
    run.clock.set(START + minute * MINUTE);
    /** Under another name the sleep it was parked on would stay asleep for good. */
    const asleep = async () =>
      (await run.store.list(RUN_ID)).filter((one) => one.status === 'sleeping');
    return { digest, run, asleep, ...timed(run) };
  };
  const HOUR = 60 * MINUTE;

  test('parked on the window, a channel behind it never reached', async () => {
    const { digest, run, sent, channel, asleep } = await parked('old.a', EMAIL_APPENDED, 60, [
      { channel: 'email', opened: 0, ms: HOUR },
    ]);
    const handle = handleOf('old.a', [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('inApp') },
    ]);
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 2, replayed: 0 });
    expect(sent).toEqual(['inApp>anax1@60m', 'email>anax1@60m']);
    expect(await asleep()).toEqual([]);
    expect(digest.open).toBe(0);
  });

  test('brought forward by an operator: the window still closes at its own end, once', async () => {
    const { digest, run, sent, channel, asleep } = await parked('old.early', EMAIL_APPENDED, 20, [
      { channel: 'email', opened: 0, ms: HOUR },
    ]);
    const handle = handleOf('old.early', [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('inApp') },
    ]);
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 2 });
    expect(sent).toEqual(['inApp>anax1@20m', 'email>anax1@60m']);
    expect(await asleep()).toEqual([]);
    expect(digest.open).toBe(0);
  });

  test('parked on a wait it measured from the flush: the digest is not sent again', async () => {
    const history: readonly Stored[] = [
      ...emailFlushed('old.b'),
      { name: 'wait:push', at: 60, status: 'sleeping', wakeAt: 65 },
    ];
    const { run, sent, channel, asleep } = await parked('old.b', history, 65, []);
    const handle = handleOf('old.b', [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('push'), wait: '5m' },
    ]);
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 2, replayed: 0 });
    expect(sent).toEqual(['push>anax1@65m']);
    expect(await asleep()).toEqual([]);
  });

  test('parked on the second of two windows', async () => {
    const history: readonly Stored[] = [
      ...emailFlushed('old.c'),
      {
        name: 'digest-allowed:sms:chunk-0',
        at: 60,
        output: { ids: ['ana'], skipped: 0, suppressed: 0 },
      },
      { name: 'digest:sms:ana', at: 60, output: { endsAt: START + 75 * MINUTE, opened: true } },
      { name: 'digest-wait:sms', at: 60, status: 'sleeping', wakeAt: 75 },
    ];
    const { digest, run, sent, channel, asleep } = await parked('old.c', history, 75, [
      { channel: 'sms', opened: 60, ms: 15 * MINUTE },
    ]);
    const handle = handleOf('old.c', [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('sms'), digest: { window: '15m' } },
    ]);
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 2, replayed: 0 });
    expect(sent).toEqual(['sms>anax1@75m']);
    expect(await asleep()).toEqual([]);
    expect(digest.open).toBe(0);
  });

  test('between attempts, its window drained into a step and the send failed', async () => {
    const [send, ...before] = [...emailFlushed('old.d')].reverse();
    const history: readonly Stored[] = [
      ...before.reverse(),
      { name: send?.name ?? '', at: 60, status: 'failed' },
    ];
    const { run, sent, channel, asleep } = await parked('old.d', history, 61, []);
    const handle = handleOf('old.d', [
      { channel: channel('email'), digest: { window: '1h' } },
      { channel: channel('inApp') },
    ]);
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 2, replayed: 0 });
    expect(sent).toEqual(['inApp>anax1@61m', 'email>anax1@61m']);
    expect(await asleep()).toEqual([]);
  });
});
