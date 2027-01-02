// What a replay may NOT decide again. A later entry's `wait`, a digest window and a failed chunk
// all run the body from the top, so an answer taken outside a durable step is taken twice: a
// channel skipped at noon fired at one, and a digest chunk sent for one set of people replayed as
// done for another.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { memoryStepStore, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { AnyNotifyChannel } from './channel';
import { deliveryChannel } from './channel';
import { memoryDigestStore } from './digest';
import { NOTIFY_CHUNK_SIZE } from './fanout-walk';
import { notifier } from './notifier';
import type { TestParams } from './notify-fixture';
import { driver, RUN_ID, recorder, START } from './notify-fixture';
import type { ChannelDelivery } from './plan';
import type { PreferenceStore } from './preferences';

const params: TestParams = { postId: '00000000-0000-7000-8000-00000000beef' };
const ANA = { params, recipients: [{ id: 'ana' }] };

// A foreign failure handed to the subject: test input, never its verdict.
const PROVIDER_503 = new RangeError('provider 503');

beforeEach(() => resetJobs());
afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

const handleOf = (
  name: string,
  deliver: readonly [ChannelDelivery<TestParams>, ...ChannelDelivery<TestParams>[]],
  maxRecipients = NOTIFY_CHUNK_SIZE,
) =>
  notifier<TestParams>({
    name,
    input: t.object({ postId: t.uuid }),
    tenant: 'none',
    key: (input) => `${name}:${input.postId}`,
    maxRecipients,
    deliver,
  });

/** Allows everyone but the ids in the set, which the test edits between attempts. */
const allowAllBut = (denied: ReadonlySet<string>): PreferenceStore => ({
  allowsMany: (query) => query.recipients.map((r) => r.id).filter((id) => !denied.has(id)),
});

describe('unit · an entry is decided on the attempt that reaches it, once', () => {
  for (const arity of ['one', 'many'] as const) {
    test(`a channel skipped by \`unless\` stays skipped when a later one waits (${arity})`, async () => {
      installNotifyStores({});
      const log = recorder();
      let online = true;
      const push: AnyNotifyChannel<TestParams> = log[arity]('push');
      const handle = handleOf(`msg.sent-${arity}`, [
        { channel: push, unless: () => online },
        { channel: log.one('email'), wait: '1h' },
      ]);
      const run = driver();

      expect(await run.once(handle, ANA)).toBeUndefined();
      online = false;
      const report = await run.finish(handle, ANA);

      expect(log.sent.map((entry) => entry.channel)).toEqual(['email']);
      expect(report).toMatchObject({ delivered: 1, skipped: 1 });
    });

    test(`a channel sent before the wait is reported delivered, not skipped (${arity})`, async () => {
      installNotifyStores({});
      const log = recorder();
      let wanted = true;
      const push: AnyNotifyChannel<TestParams> = log[arity]('push');
      const handle = handleOf(`msg.read-${arity}`, [
        { channel: push, if: () => wanted },
        { channel: log.one('email'), wait: '1h' },
      ]);
      const run = driver();

      expect(await run.once(handle, ANA)).toBeUndefined();
      wanted = false;
      const report = await run.finish(handle, ANA);

      expect(log.sent.map((entry) => entry.channel)).toEqual(['push', 'email']);
      expect(report).toMatchObject({ delivered: 2, skipped: 0 });
    });

    test(`an opt-in during a later wait does not send what was suppressed (${arity})`, async () => {
      const denied = new Set(['ana']);
      installNotifyStores({
        preferences: {
          allowsMany: (query) =>
            query.channel === 'push' && denied.has('ana')
              ? []
              : query.recipients.map((recipient) => recipient.id),
        },
      });
      const log = recorder();
      const push: AnyNotifyChannel<TestParams> = log[arity]('push');
      const handle = handleOf(`msg.opt-in-${arity}`, [
        { channel: push },
        { channel: log.one('email'), wait: '1h' },
      ]);
      const run = driver();

      expect(await run.once(handle, ANA)).toBeUndefined();
      denied.clear();
      const report = await run.finish(handle, ANA);

      expect(log.sent.map((entry) => entry.channel)).toEqual(['email']);
      expect(report).toMatchObject({ delivered: 1, suppressed: 1 });
    });
  }

  test('a FAILED entry is decided again: its condition went false before the retry', async () => {
    installNotifyStores({});
    const log = recorder();
    let wanted = true;
    const handle = handleOf('msg.retried', [
      { channel: log.broken('push', () => PROVIDER_503), if: () => wanted },
    ]);
    const run = driver();

    await expect(run.once(handle, ANA)).rejects.toBeUltimateError('X_NOTIFY_DELIVERY_FAILED');
    wanted = false;
    expect(await run.finish(handle, ANA)).toMatchObject({ delivered: 0, skipped: 1 });
  });

  test('`if` is asked once per pass, whatever the audience', async () => {
    installNotifyStores({});
    const log = recorder();
    let asked = 0;
    const size = 2 * NOTIFY_CHUNK_SIZE + 1;
    const handle = handleOf(
      'msg.wide',
      [
        {
          channel: log.one('push'),
          if: () => {
            asked += 1;
            return true;
          },
        },
      ],
      size,
    );
    const recipients = Array.from({ length: size }, (_, index) => ({ id: `r${String(index)}` }));

    expect((await driver().finish(handle, { params, recipients })).delivered).toBe(size);
    expect(asked).toBe(1);
  });

  test('a step an earlier version checkpointed still counts', async () => {
    installNotifyStores({});
    const log = recorder();
    const store = memoryStepStore();
    const done = (name: string, output: unknown) =>
      store.put({
        runId: RUN_ID,
        name,
        status: 'completed',
        output,
        startedAt: START,
        completedAt: START,
        attempts: 1,
      });
    await done('deliver:push:chunk-0', { delivered: 1, replayed: 0 });
    await done('deliver:slack', true);
    await done('deliver:pager', false);
    const handle = handleOf('msg.in-flight', [
      { channel: log.one('push') },
      { channel: log.many('slack') },
      { channel: log.many('pager') },
    ]);

    expect(await driver({ store }).finish(handle, ANA)).toEqual({
      recipients: 1,
      delivered: 2,
      suppressed: 0,
      skipped: 0,
      replayed: 1,
      digested: 0,
    });
    expect(log.sent).toEqual([]);
  });
});

describe('unit · a digest retry reaches everyone the first attempt did not', () => {
  const size = NOTIFY_CHUNK_SIZE + 2;
  const people = Array.from({ length: size }, (_, index) => ({ id: `r${String(index)}` }));
  const LAST_OF_CHUNK_ONE = `r${String(NOTIFY_CHUNK_SIZE)}`;
  const payload = { params, recipients: people };

  /** A digest whose first flush fails on the second chunk's first recipient. */
  const flaky = (name: string) => {
    const got: string[] = [];
    let failing = true;
    const channel = deliveryChannel<TestParams>('email', ({ recipient }) => {
      if (failing && recipient.id === LAST_OF_CHUNK_ONE) throw PROVIDER_503;
      got.push(recipient.id);
    });
    const handle = handleOf(name, [{ channel, digest: { window: '15m' } }], size);
    return {
      got,
      handle,
      heal: () => {
        failing = false;
      },
    };
  };

  test('an opt-out between the attempts moves nobody into a chunk already sent', async () => {
    const denied = new Set<string>();
    const digest = memoryDigestStore();
    installNotifyStores({ digest, preferences: allowAllBut(denied) });
    const { got, handle, heal } = flaky('post.opt-out');
    const run = driver();

    expect(await run.once(handle, payload)).toBeUndefined();
    await expect(run.once(handle, payload)).rejects.toBeUltimateError('X_NOTIFY_DELIVERY_FAILED');
    heal();
    denied.add('r0');
    const report = await run.finish(handle, payload);

    expect([...got].sort()).toEqual(people.map((person) => person.id).sort());
    // The one behind the failed send went out on the first attempt, and the ledger says so.
    expect(report).toMatchObject({ delivered: size - 1, replayed: 1, suppressed: 0 });
    expect(digest.open).toBe(0);
  });

  test('an opt-in between the attempts appends nothing a sent chunk would swallow', async () => {
    const denied = new Set(['r3']);
    const appended: string[] = [];
    const inner = memoryDigestStore();
    installNotifyStores({
      digest: {
        append: (input) => {
          appended.push(input.slot.recipient);
          return inner.append(input);
        },
        drain: (slot, endsAt) => inner.drain(slot, endsAt),
      },
      preferences: allowAllBut(denied),
    });
    const { got, handle, heal } = flaky('post.opt-in');
    const run = driver();

    expect(await run.once(handle, payload)).toBeUndefined();
    await expect(run.once(handle, payload)).rejects.toBeUltimateError('X_NOTIFY_DELIVERY_FAILED');
    heal();
    denied.clear();
    const report = await run.finish(handle, payload);

    expect(appended).not.toContain('r3');
    expect(got).not.toContain('r3');
    expect(report).toMatchObject({ delivered: size - 2, replayed: 1, suppressed: 1 });
  });

  test('somebody who opted out while the window was open gets no digest, and it is closed', async () => {
    const denied = new Set<string>();
    const digest = memoryDigestStore();
    installNotifyStores({ digest, preferences: allowAllBut(denied) });
    const log = recorder();
    const handle = handleOf('post.left', [
      { channel: log.one('email'), digest: { window: '15m' } },
    ]);
    const run = driver();
    const both = { params, recipients: [{ id: 'ana' }, { id: 'ben' }] };

    expect(await run.once(handle, both)).toBeUndefined();
    denied.add('ana');
    const report = await run.finish(handle, both);

    expect(log.sent.map((entry) => entry.to.join())).toEqual(['ben']);
    expect(report).toMatchObject({ delivered: 1, suppressed: 1 });
    // Left open, her next digest would open with what she had opted out of.
    expect(digest.open).toBe(0);
  });
});

describe('unit · a digest decides `if` per event, on the attempt that flushes', () => {
  const other = '00000000-0000-7000-8000-00000000d2d2';

  /** Run one opens ana's window, run two joins it; `read` holds the posts she has since read. */
  const twoEvents = async (name: string, read: ReadonlySet<string>, markRead: () => void) => {
    const digest = memoryDigestStore();
    installNotifyStores({ digest });
    const log = recorder();
    const handle = handleOf(name, [
      {
        channel: log.one('email'),
        unless: ({ event }) => read.has(event.params.postId),
        digest: { window: '15m' },
      },
    ]);
    const owner = driver({ runId: 'run-1' });
    expect(await owner.once(handle, ANA)).toBeUndefined();
    const joined = await driver({ runId: 'run-2' }).finish(handle, {
      params: { postId: other },
      recipients: ANA.recipients,
    });
    expect(joined.digested).toBe(1);
    markRead();
    return { report: await owner.finish(handle, ANA), sent: log.sent, digest };
  };

  test("the opener's event going stale does not take the events that joined with it", async () => {
    const read = new Set<string>();
    const { sent, report } = await twoEvents('post.stale', read, () => read.add(params.postId));
    expect(sent.map((entry) => entry.events)).toEqual([[`post.stale:${other}`]]);
    expect(report).toMatchObject({ delivered: 1, skipped: 0 });
  });

  test('a window that closes while the audience is still being appended asks again all the same', async () => {
    const digest = memoryDigestStore();
    const run = driver();
    const read = new Set<string>();
    installNotifyStores({
      digest: {
        ...digest,
        // A long audience, or a slow store: she reads the post, and the window is over, before the
        // pass that opened it is back from its last append.
        append: async (input) => {
          const bucket = await digest.append(input);
          read.add(params.postId);
          run.clock.advance(15 * 60_000);
          return bucket;
        },
      },
    });
    const log = recorder();
    const handle = handleOf('post.slow-append', [
      {
        channel: log.one('email'),
        unless: ({ event }) => read.has(event.params.postId),
        digest: { window: '15m' },
      },
    ]);
    const report = await run.finish(handle, ANA);
    expect(log.sent).toEqual([]);
    expect(report).toMatchObject({ delivered: 0, skipped: 1 });
    expect(digest.open).toBe(0);
  });

  test('every event stale sends nothing, and the window is closed', async () => {
    const read = new Set<string>();
    const { sent, report, digest } = await twoEvents('post.all-stale', read, () => {
      read.add(params.postId);
      read.add(other);
    });
    expect(sent).toEqual([]);
    expect(report).toMatchObject({ delivered: 0, skipped: 1 });
    expect(digest.open).toBe(0);
  });
});
