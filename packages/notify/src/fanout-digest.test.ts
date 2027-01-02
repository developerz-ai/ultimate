// The digest branch under a retry: the append step re-runs WHOLE when one of its appends fails, so
// the recipients it already appended are appended again. Each must still own the window it opened
// and appear in it once — otherwise the window is never drained and its events never sent.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { DigestAppend, DigestStore } from './digest';
import { memoryDigestStore } from './digest';
import { NotifyStoreMissingError } from './errors';
import { memoryDeliveryLedger } from './ledger';
import type { Recipient } from './notification';
import { notifier } from './notifier';
import type { Driver, Recorder, TestParams } from './notify-fixture';
import { driver, recorder, START } from './notify-fixture';
import { smsChannel } from './sms-channel';
import { memorySmsTransport } from './sms-transport';

const params: TestParams = { postId: '00000000-0000-7000-8000-00000000d1d1' };

beforeEach(() => {
  resetJobs();
});

afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

/** A memory store whose first append matching `fails` rejects, once — a dropped connection. */
const flaky = (fails: (input: DigestAppend, call: number) => boolean): DigestStore => {
  const inner = memoryDigestStore();
  let calls = 0;
  let failed = false;
  return {
    append(input) {
      calls += 1;
      if (!failed && fails(input, calls)) {
        failed = true;
        // Any coded error will do: the step runner treats every rejection as a failed attempt.
        return Promise.reject(new NotifyStoreMissingError({ notifier: 'flaky', store: 'digest' }));
      }
      return inner.append(input);
    },
    drain: (slot, endsAt) => inner.drain(slot, endsAt),
  };
};

const digestNotifier = (name: string, log: Recorder) =>
  notifier<TestParams>({
    name,
    input: t.object({ postId: t.uuid }),
    tenant: 'none',
    key: (input) => `${name}:${input.postId}`,
    deliver: [{ channel: log.one('email'), digest: { window: '15m' } }],
  });

describe('unit · fan-out digest under retry', () => {
  test('a second append after a failed first one still drains both', async () => {
    installNotifyStores({ digest: flaky((_, call) => call === 2) });
    const log = recorder();
    const handle = digestNotifier('post.retried-digest', log);
    const run = driver();
    const payload = { params, recipients: [{ id: 'ana' }, { id: 'ben' }] };

    // Attempt one: ana's append opens her window, ben's rejects, and the step fails as a whole.
    await expect(run.once(handle, payload)).rejects.toBeUltimateError('X_NOTIFY_STORE_MISSING');
    const report = await run.finish(handle, payload);

    expect(log.sent.map((entry) => entry.to.join())).toEqual(['ana', 'ben']);
    // Once each: the replayed append joined nothing a second time.
    expect(log.sent.map((entry) => entry.events.length)).toEqual([1, 1]);
    expect(report.delivered).toBe(2);
    expect(report.digested).toBe(0);
  });

  test('a retry after the window it joined was drained does not deliver its event again', async () => {
    // Run two joins ana's window (run one opened it), then fails on ben. Run one flushes the window
    // — ana gets both events — and the row is gone, so nothing the STORE holds remembers that run
    // two's event was in it. Only run two's own step history can.
    installNotifyStores({
      digest: flaky(
        (input) => input.appender.startsWith('run-2:') && input.slot.recipient === 'ben',
      ),
    });
    const log = recorder();
    const handle = digestNotifier('post.drained-digest', log);
    const first = { params, recipients: [{ id: 'ana' }] };
    const second = {
      params: { postId: '00000000-0000-7000-8000-00000000d2d2' },
      recipients: [{ id: 'ana' }, { id: 'ben' }],
    };
    const one = driver({ runId: 'run-1' });
    const two = driver({ runId: 'run-2' });

    expect(await one.once(handle, first)).toBeUndefined();
    await expect(two.once(handle, second)).rejects.toBeUltimateError('X_NOTIFY_STORE_MISSING');
    await one.finish(handle, first);
    // Retried later, so any window it opens closes at a different instant than the drained one —
    // the ledger keys a digest by its window, and must not be what hides a second delivery.
    two.clock.set(one.clock.now().getTime() + 60_000);
    await two.finish(handle, second);

    const sent = log.sent.map((entry) => `${entry.to.join()}:${String(entry.events.length)}`);
    expect(sent).toEqual(['ana:2', 'ben:1']);
  });

  test('each recipient claims its digest under its OWN window end, not the run maximum', async () => {
    // Ana's window opens on attempt one; ben's append fails, and attempt two opens his a minute
    // later. Two windows, two ends: keyed by the later one, ana's claim would collide with any other
    // run whose maximum lands on that instant and read `sent` for a window it never delivered.
    const ledger = memoryDeliveryLedger();
    installNotifyStores({ digest: flaky((_, call) => call === 2), ledger });
    const log = recorder();
    const handle = digestNotifier('post.own-window', log);
    const run = driver();
    const payload = { params, recipients: [{ id: 'ana' }, { id: 'ben' }] };

    await expect(run.once(handle, payload)).rejects.toBeUltimateError('X_NOTIFY_STORE_MISSING');
    run.clock.set(START + 60_000);
    await run.finish(handle, payload);

    const window = 15 * 60_000;
    const claimed = async (recipient: string, endsAt: number) =>
      (
        await ledger.find({
          notifier: 'post.own-window',
          key: `digest:post.own-window:${String(endsAt)}`,
          recipient,
          channel: 'email',
        })
      )?.status;
    expect(await claimed('ana', START + window)).toBe('sent');
    expect(await claimed('ben', START + 60_000 + window)).toBe('sent');
  });
});

// One person is known differently to each run that notifies them: another org's row has its own number,
// language and zone. The run that sends knew its own alone, and wrote to both numbers in one language.
describe('unit · a digest event goes out as its own run knew the person', () => {
  const MINE = { id: 'ana', to: '+441134960001', locale: 'en', tz: 'Europe/London' };
  const THEIRS = { id: 'ana', to: '+4915112345678', locale: 'de', tz: 'Europe/Berlin' };
  const post = (digit: number) => ({ postId: `00000000-0000-7000-8000-00000000d${digit}d1` });

  const texted = async (
    second: Recipient,
    before?: (run: Driver, digest: DigestStore) => Promise<unknown>,
  ) => {
    const digest = memoryDigestStore();
    const asked: string[] = [];
    installNotifyStores({
      digest,
      preferences: {
        allowsMany: ({ recipients }) =>
          recipients.map(({ id, to, locale, tz }) => {
            asked.push([to, locale, tz].join(' '));
            return id;
          }),
      },
    });
    const transport = memorySmsTransport();
    const handle = notifier<TestParams>({
      name: 'post.texted',
      input: t.object({ postId: t.uuid }),
      tenant: 'none',
      key: (input) => input.postId,
      deliver: [
        {
          channel: smsChannel<TestParams>({
            transport,
            message: () => ({ key: 'sms.post' }),
            translate: (locale) => (key) => `${locale} ${key}`,
          }),
          digest: { window: '15m' },
        },
      ],
    });
    const runs = [MINE, second].map((recipient, index) => ({
      run: driver({ runId: `run-${String(index)}` }),
      payload: { params: post(index), recipients: [recipient] },
    }));
    for (const { run, payload } of runs) await run.once(handle, payload);
    const [first] = runs;
    if (first === undefined) return expect.unreachable('the run that opened the window');
    await before?.(first.run, digest);
    asked.length = 0;
    await first.run.finish(handle, first.payload);
    return { asked, sent: transport.sent.map(({ to, body }) => `${to} ${body}`) };
  };

  test('each number is texted in the language its own run named', async () => {
    const { asked, sent } = await texted(THEIRS);
    expect(sent).toEqual(['+441134960001 en sms.post', '+4915112345678 de sms.post']);
    // And the store that holds quiet hours is asked with the zone that goes with it.
    expect(asked).toEqual(['+441134960001 en Europe/London', '+4915112345678 de Europe/Berlin']);
  });

  test('one number two runs know in two languages gets one text, in the newer', async () => {
    const { sent } = await texted({ ...THEIRS, to: MINE.to });
    expect(sent).toEqual(['+441134960001 de sms.post']);
  });

  test('an event 33.5 put there, with its address alone, takes the rest from the run that sends', async () => {
    const { sent } = await texted(MINE, (run, digest) =>
      digest.append({
        slot: { recipient: 'ana', notifier: 'post.texted', channel: 'sms', group: 'post.texted' },
        event: {
          ...{ notifier: 'post.texted', key: 'old', params: post(9), at: run.clock.now() },
          ...{ to: THEIRS.to },
        },
        windowMs: 1,
        now: new Date(START),
        appender: 'old:ana',
      }),
    );
    expect(sent).toEqual(['+441134960001 en sms.post', '+4915112345678 en sms.post']);
  });
});
