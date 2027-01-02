// One address that is refused for good, and everybody else. No retry changes it, so the run ends there:
// whoever had not been reached by then never was, and the events of a digest were drained with it.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { executeJob, memoryJobDriver, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import { deliveryChannel } from './channel';
import { memoryDigestStore } from './digest';
import { NOTIFY_CHUNK_SIZE, NOTIFY_DELIVERY_WIDTH } from './fanout-walk';
import { memoryDeliveryLedger } from './ledger';
import type { Recipient } from './notification';
import { notifier } from './notifier';
import { driver } from './notify-fixture';
import { NotifyPushProviderRefusedError } from './push-errors';

type Week = { orgId: string; week: string };
/** A refusal whose code says no retry changes it. */
const REFUSED = new NotifyPushProviderRefusedError({ provider: 'apns', status: 403, reason: 'x' });
// A foreign failure handed to the subject: test input, never its verdict.
const PROVIDER_503 = new RangeError('provider 503');
const TERMINAL = { code: 'X_NOTIFY_DELIVERY_FAILED', retry: 'terminal' };

beforeEach(() => {
  resetJobs();
  installNotifyStores({ ledger: memoryDeliveryLedger(), digest: memoryDigestStore() });
});
afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

/** A channel that writes down whom it reached, by address, and throws what `failing` says. */
const weekly = (
  failing: ReadonlyMap<string, unknown>,
  window?: '15m',
  wanted: (orgId: string) => boolean = () => true,
) => {
  const told: string[] = [];
  const seen = { now: 0, most: 0 };
  const channel = deliveryChannel<Week>('sms', async ({ recipient, batch }) => {
    const to = recipient.to ?? recipient.id;
    seen.now += 1;
    seen.most = Math.max(seen.most, seen.now);
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    seen.now -= 1;
    if (failing.has(to)) throw failing.get(to);
    told.push(`${to}: ${batch.map(({ params }) => params.orgId).join()}`);
  });
  const handle = notifier<Week>({
    name: 'weekly',
    input: t.object({ orgId: t.string, week: t.string }),
    tenant: ({ orgId }) => orgId,
    key: ({ week }) => `week:${week}`,
    maxRecipients: 2 * NOTIFY_CHUNK_SIZE,
    deliver: [
      {
        ...{ channel, if: ({ event }) => wanted(event.params.orgId) },
        ...(window === undefined ? {} : { digest: { window } }),
      },
    ],
  } as Parameters<typeof notifier<Week>>[0]);
  return { told, seen, handle };
};
const of = (orgId: string, recipients: readonly Recipient[]) => ({
  params: { orgId, week: '52' },
  recipients: [...recipients],
});
const crowd = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `r${String(index)}` }));

describe('unit · one address refused for good keeps nobody else from being told', () => {
  test('a digest goes to every other person of its window', async () => {
    const { told, handle } = weekly(new Map([['r0', REFUSED]]), '15m');
    const run = driver<Week>();
    const payload = of('org-a', crowd(3));
    expect(await run.once(handle, payload)).toBeUndefined();
    await expect(run.once(handle, payload)).rejects.toMatchObject(TERMINAL);
    expect(told).toEqual(['r1: org-a', 'r2: org-a']);
  });

  test("a digest goes to the same person's other address", async () => {
    const { told, handle } = weekly(new Map([['+491', REFUSED]]), '15m');
    const runs = ['org-a', 'org-b'].map((orgId, index) => ({
      run: driver<Week>({ runId: orgId }),
      payload: of(orgId, [{ id: 'ana', to: `+49${String(index + 1)}` }]),
    }));
    for (const { run, payload } of runs) await run.once(handle, payload);
    const [first] = runs;
    if (first === undefined) return expect.unreachable('the run that opened the window');
    await expect(first.run.once(handle, first.payload)).rejects.toMatchObject(TERMINAL);
    expect(told).toEqual(['+492: org-b']);
  });

  // `if` is asked per event, and a window holds other runs' events: one of them that cannot be answered
  // is about whoever it was for, at the address it was for.
  for (const [what, theirs, expected] of [
    [
      'goes to everybody else',
      { id: 'ben', to: '+492' },
      // And Ben hears of the one that could be answered: no retry was going to tell him of it.
      ['+491: org-a', '+492: org-a'],
    ],
    ['goes to their other address', { id: 'ben', to: '+493' }, ['+491: org-a', '+492: org-a']],
  ] as const) {
    test(`a digest ${what} when the condition of one person's event fails`, async () => {
      let asking = false;
      const { told, handle } = weekly(new Map(), '15m', (orgId) => {
        if (asking && orgId === 'org-b') throw REFUSED;
        return true;
      });
      const first = driver<Week>({ runId: 'org-a' });
      const payload = of('org-a', [
        { id: 'ana', to: '+491' },
        { id: 'ben', to: '+492' },
      ]);
      await first.once(handle, payload);
      await driver<Week>({ runId: 'org-b' }).once(handle, of('org-b', [theirs]));
      asking = true;
      await expect(first.once(handle, payload)).rejects.toBe(REFUSED);
      expect(told).toEqual([...expected]);
      // What could not be answered was not sent, and is asked for again.
      asking = false;
      await first.once(handle, payload);
      expect(told.join()).toContain('org-b');
      expect(new Set(told).size).toBe(told.length);
    });
  }

  // A comment that is deleted while the window is open, and a condition that reads it.
  for (const asked of ['condition', 'preferences'] as const) {
    for (const [when, why, attempts] of [
      ['fail for good', REFUSED, 1],
      ['fail on every attempt', PROVIDER_503, 2],
    ] as const) {
      test(`a digest whose ${asked} ${when} for one event tells of the others, once`, async () => {
        let failing: unknown;
        const answer = (orgId: string): boolean => {
          if (failing !== undefined && orgId === 'org-b') throw failing;
          return true;
        };
        installNotifyStores({
          ledger: memoryDeliveryLedger(),
          digest: memoryDigestStore(),
          preferences: {
            allowsMany: async ({ recipients, event }) => {
              if (asked === 'preferences') answer((event.params as Week).orgId);
              return recipients.map(({ id }) => id);
            },
          },
        });
        const { told, handle } = weekly(
          new Map(),
          '15m',
          asked === 'condition' ? answer : undefined,
        );
        const ana = { id: 'ana', to: '+491' };
        const first = driver<Week>({ runId: 'org-a' });
        const payload = of('org-a', [ana]);
        await first.once(handle, payload);
        for (const orgId of ['org-b', 'org-c']) {
          await driver<Week>({ runId: orgId }).once(handle, of(orgId, [ana]));
        }
        failing = why;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          // While a retry may still answer for it, the digest waits for that one, and is whole.
          expect(told).toEqual([]);
          const last = { finalAttempt: attempt === 2 };
          await expect(first.once(handle, payload, last)).rejects.toBe(why);
        }
        expect(told).toEqual(['+491: org-a,org-c']);
        // `x jobs retry`, with the cause still there, and then without it.
        await expect(first.once(handle, payload, { finalAttempt: true })).rejects.toBe(why);
        expect(told).toEqual(['+491: org-a,org-c']);
        failing = undefined;
        await first.once(handle, payload);
        expect(told).toEqual(['+491: org-a,org-c', '+491: org-a,org-b,org-c']);
      });
    }
  }

  test('a digest some retry could still deliver is retried, whoever was refused first', async () => {
    const failing = new Map<string, unknown>([
      ['r0', REFUSED],
      ['r1', PROVIDER_503],
    ]);
    const { told, handle } = weekly(failing, '15m');
    const run = driver<Week>();
    const payload = of('org-a', crowd(3));
    await run.once(handle, payload);
    const failure = await run.once(handle, payload).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'X_NOTIFY_DELIVERY_FAILED' });
    expect(failure).not.toMatchObject(TERMINAL);
    failing.delete('r1');
    await expect(run.once(handle, payload)).rejects.toMatchObject(TERMINAL);
    // Each of the two once: the ledger answers for who was reached before the retry.
    expect(told).toEqual(['r2: org-a', 'r1: org-a']);
  });

  test('a digest has as many sends in flight as any other delivery', async () => {
    const { told, seen, handle } = weekly(new Map(), '15m');
    await driver<Week>().finish(handle, of('org-a', crowd(40)));
    expect(told).toHaveLength(40);
    expect(seen.most).toBe(NOTIFY_DELIVERY_WIDTH);
  });

  for (const window of [undefined, '15m'] as const) {
    const what = window === undefined ? 'a delivery' : 'a digest';
    const everybody = crowd(NOTIFY_CHUNK_SIZE + 3);

    test(`${what} goes on to the audience's next chunk`, async () => {
      const { told, handle } = weekly(new Map([['r0', REFUSED]]), window);
      const run = driver<Week>();
      const payload = of('org-a', everybody);
      if (window !== undefined) await run.once(handle, payload);
      await expect(run.once(handle, payload)).rejects.toMatchObject(TERMINAL);
      expect(told).toHaveLength(everybody.length - 1);
    });

    test(`${what} no attempt is left for goes on to the next chunk too`, async () => {
      const { told, handle } = weekly(new Map([['r0', PROVIDER_503]]), window);
      const run = driver<Week>();
      const payload = of('org-a', everybody);
      if (window !== undefined) await run.once(handle, payload);
      // A retry is coming: the next chunk waits for it, behind a provider that may be down.
      await expect(run.once(handle, payload)).rejects.toMatchObject({
        code: 'X_NOTIFY_DELIVERY_FAILED',
      });
      expect(told).toHaveLength(NOTIFY_CHUNK_SIZE - 1);
      await expect(run.once(handle, payload, { finalAttempt: true })).rejects.toMatchObject({
        code: 'X_NOTIFY_DELIVERY_FAILED',
      });
      expect(told).toHaveLength(everybody.length - 1);
    });
  }
});

/** A failure of `code`, which says by itself what a retry is worth. */
const coded = (code: string) =>
  new UltimateError({ code, cause: 'as the test says', fix: 'x doctor --json' });

/** The ledger with `held`'s deliveries in the hands of another attempt, for as long as they are in it. */
const ledgerHolding = (held: ReadonlySet<string>) => {
  const ledger = memoryDeliveryLedger();
  const claim: typeof ledger.claim = async (asked, at) =>
    held.has(asked.recipient ?? '')
      ? { outcome: 'held', retryAfterMs: 1_000 }
      : ledger.claim(asked, at);
  return { ...ledger, claim };
};

// The run fails with one of them, and jobs goes by that one: whether a retry comes, and whether it counts.
describe('unit · of several failures, one that a retry follows decides', () => {
  for (const window of [undefined, '15m'] as const) {
    const what = window === undefined ? 'a delivery' : 'a digest';

    test(`${what} another attempt holds gets its retry, though the last attempt failed for somebody else`, async () => {
      const held = new Set(['r1']);
      installNotifyStores({ ledger: ledgerHolding(held), digest: memoryDigestStore() });
      const { told, handle } = weekly(new Map([['r0', PROVIDER_503]]), window);
      const run = driver<Week>();
      const payload = of('org-a', crowd(3));
      if (window !== undefined) await run.once(handle, payload);
      const last = () => run.once(handle, payload, { finalAttempt: true });
      await expect(last()).rejects.toMatchObject({ code: 'X_NOTIFY_DELIVERY_HELD' });
      expect(told).toEqual(['r2: org-a']);
      // Its claimant died: the one that was sent is not sent again for it.
      held.clear();
      await expect(last()).rejects.toMatchObject({ code: 'X_NOTIFY_DELIVERY_FAILED' });
      expect(told).toEqual(['r2: org-a', 'r1: org-a']);
    });
  }

  for (const asked of ['condition', 'preferences'] as const) {
    test(`a digest whose ${asked} fail for two events is retried, whichever failed for good`, async () => {
      const failing = new Map<string, unknown>();
      const answer = (orgId: string): boolean => {
        if (failing.has(orgId)) throw failing.get(orgId);
        return true;
      };
      installNotifyStores({
        ledger: memoryDeliveryLedger(),
        digest: memoryDigestStore(),
        preferences: {
          allowsMany: async ({ recipients, event }) => {
            if (asked === 'preferences') answer((event.params as Week).orgId);
            return recipients.map(({ id }) => id);
          },
        },
      });
      const { told, handle } = weekly(new Map(), '15m', asked === 'condition' ? answer : undefined);
      const ana = { id: 'ana', to: '+491' };
      const first = driver<Week>({ runId: 'org-a' });
      const payload = of('org-a', [ana, { id: 'ben', to: '+492' }]);
      await first.once(handle, payload);
      for (const orgId of ['org-b', 'org-c']) {
        await driver<Week>({ runId: orgId }).once(handle, of(orgId, [ana]));
      }
      failing.set('org-b', REFUSED).set('org-c', PROVIDER_503);
      await expect(first.once(handle, payload)).rejects.toBe(PROVIDER_503);
      // Nobody else's digest waits for the two.
      expect(told).toEqual(['+492: org-a']);
      failing.clear();
      await first.once(handle, payload);
      expect(told).toEqual(['+492: org-a', '+491: org-a,org-b,org-c']);
    });
  }

  // Through the queue: what the fan-out takes for the end of the run is what jobs ends it on.
  for (const [code, outcome] of [
    ['X_NOTIFY_DELIVERY_HELD', 'retried'],
    ['X_RATE_LIMITED', 'retried'],
    // "Later", and counted all the same.
    ['X_BREAKER_OPEN', 'dead-lettered'],
  ] as const) {
    test(`${code} on the last attempt: the run is ${outcome}, and the next chunk ${outcome === 'retried' ? 'waits for it' : 'goes out'}`, async () => {
      installNotifyStores({
        ledger: memoryDeliveryLedger(),
        preferences: {
          allowsMany: async ({ recipients }) => {
            if (recipients.some(({ id }) => id === 'r0')) throw coded(code);
            return recipients.map(({ id }) => id);
          },
        },
      });
      const { told, handle } = weekly(new Map());
      const { clock, ctx } = driver<Week>();
      const queue = memoryJobDriver({ clock });
      const attempts = handle.retry.attempts;
      const input = of('org-a', crowd(NOTIFY_CHUNK_SIZE + 1));
      const where = { name: handle.name, queue: 'default', tenantId: 'org-a' };
      await queue.enqueue({ ...where, input, idempotencyKey: 'k', maxAttempts: attempts });
      const how = { queues: ['default'], limit: 1, visibilityTimeoutMs: 60_000, workerId: 'w' };
      const [claimed] = await queue.claim(how);
      if (claimed === undefined) return expect.unreachable('the run was due');
      const last = { ...claimed, attempt: attempts };
      const ended = await executeJob({ driver: queue, claimed: last, handle, ctx, clock });
      expect([ended.outcome, ended.code]).toEqual([outcome, code]);
      expect(told).toHaveLength(outcome === 'retried' ? 0 : 1);
    });
  }
});
