// Two orgs whose notifier answers ONE `key`, told the same week: each org's audience hears of it. The
// queue runs both (its namespace has the tenant in it), so neither the ledger, the inbox nor an SMS
// provider may take the second for the first.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Ctx } from '@ultimat3/core';
import { runWithContext, tryUseContext, userActor } from '@ultimat3/core';
import { memoryStepStore, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { BulkNotifyChannel, NotifyChannel } from './channel';
import { bulkChannel, deliveryChannel } from './channel';
import { inAppChannel } from './channel-in-app';
import type { Mailer } from './channel-mail';
import { mailChannel } from './channel-mail';
import { memoryDigestStore } from './digest';
import { memoryInboxStore } from './inbox';
import { memoryDeliveryLedger } from './ledger';
import { notifier } from './notifier';
import { driver, START } from './notify-fixture';
import type { ChannelDelivery } from './plan';
import { smsChannel, smsIdempotencyKey } from './sms-channel';
import { memorySmsTransport } from './sms-transport';

type Week = { orgId: string; week: string };
const ORGS = ['org-a', 'org-b'] as const;

beforeEach(() => resetJobs());
afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

const weekly = (channel: NotifyChannel<Week> | BulkNotifyChannel<Week>, window?: '15m') =>
  notifier<Week>({
    name: 'weekly',
    input: t.object({ orgId: t.string, week: t.string }),
    tenant: ({ orgId }) => orgId,
    key: ({ week }) => `week:${week}`,
    deliver: [{ channel, ...(window === undefined ? {} : { digest: { window } }) }],
  } as Parameters<typeof notifier<Week>>[0]);

const payloadOf = (orgId: string) => ({
  params: { orgId, week: '52' },
  recipients: [{ id: 'ana' }],
});

describe('unit · two orgs under one notifier key', () => {
  test('each org hears of it once, on an individual and on a bulk channel', async () => {
    for (const arity of ['one', 'many'] as const) {
      resetJobs();
      installNotifyStores({ ledger: memoryDeliveryLedger() });
      const told: string[] = [];
      const handle = weekly(
        arity === 'one'
          ? deliveryChannel<Week>('email', ({ event }) => void told.push(event.params.orgId))
          : bulkChannel<Week>('slack', ({ event }) => void told.push(event.params.orgId)),
      );
      for (const orgId of ORGS)
        await driver<Week>({ runId: orgId }).finish(handle, payloadOf(orgId));
      expect(told).toEqual([...ORGS]);
      // The same event sent again, by a run with no step of the first: the ledger still knows it.
      for (const orgId of ORGS) {
        const again = await driver<Week>({ runId: `${orgId}-2` }).finish(handle, payloadOf(orgId));
        expect(again).toMatchObject({ delivered: 0, replayed: 1 });
      }
      expect(told).toEqual([...ORGS]);
    }
  });

  test('a digest window is opened under the group as the app said it, so any release can flush it', async () => {
    const digest = memoryDigestStore();
    const groups: string[] = [];
    installNotifyStores({
      ledger: memoryDeliveryLedger(),
      digest: {
        append: (input) => {
          groups.push(input.slot.group);
          return digest.append(input);
        },
        drain: (slot, endsAt) => digest.drain(slot, endsAt),
      },
    });
    const handle = weekly(
      deliveryChannel<Week>('email', () => undefined),
      '15m',
    );
    await driver<Week>({ runId: 'org-a' }).finish(handle, payloadOf('org-a'));
    expect(groups).toEqual(['weekly']);
  });

  test('the inbox keeps a row for each', async () => {
    const inbox = memoryInboxStore();
    installNotifyStores({ ledger: memoryDeliveryLedger(), inbox });
    const handle = weekly(inAppChannel<Week>());
    for (const orgId of ORGS) {
      const actor = userActor({ id: 'worker', orgId });
      await driver<Week>({ runId: orgId, actor }).finish(handle, payloadOf(orgId));
    }
    const rows = await inbox.list({ recipient: 'ana' });
    expect(rows.map((row) => (row.params as Week).orgId).toSorted()).toEqual([...ORGS]);
  });

  test('an event of another org in the window is kept as its own, in the inbox and at the provider', async () => {
    const inbox = memoryInboxStore();
    installNotifyStores({ ledger: memoryDeliveryLedger(), digest: memoryDigestStore(), inbox });
    const transport = memorySmsTransport();
    const sms = smsChannel<Week>({
      ...{ transport, message: () => ({ key: 'sms.week' }), translate: () => String },
    });
    const handle = notifier<Week>({
      name: 'weekly',
      input: t.object({ orgId: t.string, week: t.string }),
      tenant: ({ orgId }) => orgId,
      key: ({ week }) => `week:${week}`,
      deliver: [
        { channel: inAppChannel<Week>(), digest: { window: '15m' } },
        { channel: sms, digest: { window: '15m' } },
      ],
    } as Parameters<typeof notifier<Week>>[0]);
    const runs = ORGS.map((orgId) => {
      const actor = userActor({ id: 'worker', orgId });
      const recipients = [{ id: 'ana', to: '+4915112345678' }];
      return {
        run: driver<Week>({ runId: orgId, actor }),
        payload: { ...payloadOf(orgId), recipients },
      };
    });
    // The first org opens the window, the second joins it, and the first one's run flushes both.
    for (const { run, payload } of runs) await run.once(handle, payload);
    for (const { run, payload } of runs) await run.finish(handle, payload);
    const rows = await inbox.list({ recipient: 'ana' });
    expect(rows.map((row) => (row.params as Week).orgId).toSorted()).toEqual([...ORGS]);
    // Named by the window, which is the person's and no org's.
    const window = `digest:weekly:${String(START + 900_000)}`;
    expect(transport.sent.map((sent) => sent.idempotencyKey)).toEqual([
      smsIdempotencyKey('weekly', window, 'sms', 'ana'),
    ]);
  });

  // One person, a contact of their own in each org: the run that sends holds the first org's alone.
  test('an event of a window goes to the address its own run had, and to no other', async () => {
    const digest = memoryDigestStore();
    installNotifyStores({ ledger: memoryDeliveryLedger(), digest });
    const told: string[] = [];
    let refused = 1;
    const mailer: Mailer<Week> = {
      send: async ({ to, batch }) => {
        const lost = to === 'ana@b.example' && refused-- > 0;
        await (lost && Promise.reject(new TypeError('connection reset')));
        told.push(`${to}: ${batch.map(({ params }) => params.orgId).join()}`);
      },
    };
    const handle = weekly(mailChannel<Week>({ mailer }), '15m');
    const addressed = { 'org-a': 'ana@a.example', 'org-b': 'ana@b.example', 'org-c': undefined };
    const runs = [...Object.entries(addressed), ['org-d', 'ana@a.example'] as const].map(
      ([orgId, to]) => ({
        run: driver<Week>({ runId: orgId }),
        payload: { ...payloadOf(orgId), recipients: [{ id: 'ana', to }] },
      }),
    );
    for (const { run, payload } of runs) await run.once(handle, payload);
    const [first] = runs;
    if (first === undefined) return expect.unreachable('the run that opened the window');
    // 33.4 names no address: such an event goes where the run that sends reaches the person.
    const slot = { recipient: 'ana', notifier: 'weekly', channel: 'email', group: 'weekly' };
    const { params } = payloadOf('org-e');
    const event = { notifier: 'weekly', key: 'week:52', params, at: first.run.clock.now() };
    await digest.append({ slot, event, windowMs: 1, now: new Date(START), appender: 'old:ana' });
    await expect(first.run.once(handle, first.payload)).rejects.toThrow('X_NOTIFY');
    await first.run.finish(handle, first.payload);
    expect(told).toEqual(['ana@a.example: org-a,org-d,org-e', 'ana@b.example: org-b']);
  });

  // The store goes by the address, as a list of unsubscribed ones does. Asked with the address of the run
  // that sends, it answered for the first org's, and the second's mail went where nobody wants it.
  test.each([
    ['ana@b.example', ['ana@a.example']],
    ['ana@a.example', ['ana@b.example']],
  ])('an opt-out of %s holds for that address alone', async (gone, reached) => {
    const optedOut = new Set<string>();
    installNotifyStores({
      ledger: memoryDeliveryLedger(),
      digest: memoryDigestStore(),
      preferences: {
        allowsMany: ({ recipients }) =>
          recipients.filter(({ to }) => !optedOut.has(to ?? '')).map(({ id }) => id),
      },
    });
    const told: string[] = [];
    const mailer: Mailer<Week> = { send: async ({ to }) => void told.push(to) };
    const handle = weekly(mailChannel<Week>({ mailer }), '15m');
    const runs = ORGS.map((orgId) => ({
      run: driver<Week>({ runId: orgId }),
      payload: {
        ...payloadOf(orgId),
        recipients: [{ id: 'ana', to: `ana@${orgId.slice(-1)}.example` }],
      },
    }));
    for (const { run, payload } of runs) await run.once(handle, payload);
    optedOut.add(gone);
    for (const { run, payload } of runs) await run.finish(handle, payload);
    expect(told).toEqual(reached);
  });

  // Muted while the window is open, so both events are in it. Whoever came first used to answer for
  // both: the quiet org's event went out, or the other org's was dropped with it.
  for (const first of ORGS) {
    const orgs = ORGS.toSorted((a, b) => Number(b === first) - Number(a === first));
    const flushed = async (mute: () => void, unless?: (orgId: string) => boolean) => {
      const told: string[] = [];
      const handle = notifier<Week>({
        name: 'weekly',
        input: t.object({ orgId: t.string, week: t.string }),
        tenant: ({ orgId }) => orgId,
        key: ({ week }) => `week:${week}`,
        deliver: [
          {
            channel: deliveryChannel<Week>('email', ({ batch }) => {
              told.push(...batch.map(({ params }) => params.orgId));
            }),
            digest: { window: '15m' },
            ...(unless === undefined ? {} : { unless: ({ event }) => unless(event.params.orgId) }),
          },
        ],
      } as Parameters<typeof notifier<Week>>[0]);
      const runs = orgs.map((orgId) => ({ orgId, run: driver<Week>({ runId: orgId }) }));
      for (const { orgId, run } of runs) await run.once(handle, payloadOf(orgId));
      mute();
      const reports = [];
      for (const { orgId, run } of runs) reports.push(await run.finish(handle, payloadOf(orgId)));
      return { told, owner: reports[0] };
    };

    test(`one org's \`unless\` says nothing about the other's event, ${first} first`, async () => {
      installNotifyStores({ ledger: memoryDeliveryLedger(), digest: memoryDigestStore() });
      const muted = new Set<string>();
      const { told } = await flushed(
        () => muted.add('org-b'),
        (orgId) => muted.has(orgId),
      );
      expect(told).toEqual(['org-a']);
    });

    test(`one org's opt-out says nothing about the other's event, ${first} first`, async () => {
      const muted = new Set<string>();
      const asked: string[] = [];
      installNotifyStores({
        ledger: memoryDeliveryLedger(),
        digest: memoryDigestStore(),
        preferences: {
          allowsMany: ({ recipients, event }) => {
            const { orgId } = event.params as Week;
            asked.push(orgId);
            return muted.has(orgId) ? [] : recipients.map(({ id }) => id);
          },
        },
      });
      const { told, owner } = await flushed(() => muted.add('org-b'));
      expect(told).toEqual(['org-a']);
      expect(owner).toMatchObject({ delivered: 1, suppressed: 0 });
      // One read for each org when its event joins, one for each when the window closes.
      expect(asked.toSorted()).toEqual(['org-a', 'org-a', 'org-b', 'org-b']);
      // Both opted out: nobody is told, and the person counts once.
      resetJobs();
      muted.clear();
      const both = await flushed(() => {
        for (const orgId of ORGS) muted.add(orgId);
      });
      expect(both.told).toEqual([]);
      expect(both.owner).toMatchObject({ delivered: 0, suppressed: 1 });
    });
  }

  test('a store that goes by what an event is about is asked about each event of a window', async () => {
    for (const muted of ['one', 'two']) {
      resetJobs();
      let quiet: string | undefined;
      installNotifyStores({
        ledger: memoryDeliveryLedger(),
        digest: memoryDigestStore(),
        preferences: {
          allowsMany: ({ recipients, event }) =>
            (event.params as Week).week === quiet ? [] : recipients.map(({ id }) => id),
        },
      });
      const told: string[] = [];
      const handle = weekly(
        deliveryChannel<Week>('email', ({ batch }) => {
          told.push(...batch.map(({ params }) => params.week));
        }),
        '15m',
      );
      const runs = ['one', 'two'].map((week) => ({
        run: driver<Week>({ runId: week }),
        payload: { params: { orgId: 'org-a', week }, recipients: [{ id: 'ana' }] },
      }));
      for (const { run, payload } of runs) await run.once(handle, payload);
      quiet = muted;
      for (const { run, payload } of runs) await run.finish(handle, payload);
      expect(told).toEqual(['one', 'two'].filter((week) => week !== muted));
    }
  });

  // The run that opened the window sends it, and an adapter or a gate that reads its own tables does so
  // by the org of `ctx`, or of the ambient one: the first org's rows used to answer for the second's.
  describe('a gate that goes by the caller', () => {
    const digested = (told: string[], gates: Pick<ChannelDelivery<Week>, 'if' | 'unless'> = {}) => {
      const handle = notifier<Week>({
        name: 'weekly',
        input: t.object({ orgId: t.string, week: t.string }),
        tenant: ({ orgId }) => orgId,
        key: ({ week }) => `week:${week}`,
        deliver: [
          {
            channel: deliveryChannel<Week>('email', ({ batch }) => {
              told.push(...batch.map(({ params }) => params.orgId));
            }),
            digest: { window: '15m' },
            ...gates,
          },
        ],
      } as Parameters<typeof notifier<Week>>[0]);
      const runs = ORGS.map((orgId) => {
        const run = driver<Week>({ runId: orgId, actor: userActor({ id: 'worker', orgId }) });
        // The run's own context is the ambient one, as in the worker.
        return (step: 'once' | 'finish') =>
          runWithContext(run.ctx, () => run[step](handle, payloadOf(orgId)));
      });
      return async (step: 'once' | 'finish') => {
        for (const run of runs) await run(step);
      };
    };

    test('is asked under the org of the event, whichever run sends', async () => {
      const asked: string[] = [];
      const note = (what: string, event: string, ctx: Ctx) => {
        const ambient = tryUseContext()?.actor.orgId;
        asked.push(`${what}: ${event} under ${String(ctx.actor.orgId)}/${String(ambient)}`);
      };
      installNotifyStores({
        ledger: memoryDeliveryLedger(),
        digest: memoryDigestStore(),
        preferences: {
          *allowsMany({ recipients, event, ctx }) {
            note('preferences', (event.params as Week).orgId, ctx);
            yield* recipients.map(({ id }) => id);
          },
        },
      });
      const told: string[] = [];
      const run = digested(told, {
        if: ({ event, ctx }) => {
          note('if', event.params.orgId, ctx);
          return true;
        },
        unless: ({ event, ctx }) => {
          note('unless', event.params.orgId, ctx);
          return false;
        },
      });
      await run('once');
      asked.length = 0;
      await run('finish');
      expect(told).toEqual([...ORGS]);
      expect(asked.toSorted()).toEqual(
        ['if', 'preferences', 'unless'].flatMap((what) =>
          ORGS.map((org) => `${what}: ${org} under ${org}/${org}`),
        ),
      );
    });

    test("finds the second org's opt-out, though the first org's run sends", async () => {
      const muted = new Set<string | undefined>();
      installNotifyStores({
        ledger: memoryDeliveryLedger(),
        digest: memoryDigestStore(),
        preferences: {
          allowsMany: ({ recipients, ctx }) =>
            muted.has(ctx.actor.orgId) ? [] : recipients.map(({ id }) => id),
        },
      });
      const told: string[] = [];
      const run = digested(told);
      await run('once');
      muted.add('org-b');
      await run('finish');
      expect(told).toEqual(['org-a']);
    });
  });

  // An event key is the app's own text, and may be its caller's.
  test('the SMS provider is handed a key of each org, whatever an org can spell', async () => {
    const transport = memorySmsTransport();
    const channel = smsChannel<Week>({
      ...{ transport, message: () => ({ key: 'sms.week' }), translate: () => String },
    });
    installNotifyStores({ ledger: memoryDeliveryLedger() });
    const handle = weekly(channel);
    const weeks = ['52', '["week:52","org-b"]', '52","org-b', '52","sms","ana'];
    for (const orgId of ORGS) {
      for (const week of weeks) {
        await driver<Week>({ runId: `${orgId}-${week}` }).finish(handle, {
          params: { orgId, week },
          recipients: [{ id: 'ana', to: '+4915112345678' }],
        });
      }
    }
    expect(new Set(transport.sent.map((sms) => sms.idempotencyKey)).size).toBe(8);
  });

  test('a digest is one text to the provider, though an event of it is muted before the retry', async () => {
    const muted = new Set<string>();
    installNotifyStores({
      ledger: memoryDeliveryLedger(),
      digest: memoryDigestStore(),
      preferences: {
        allowsMany: ({ recipients, event }) =>
          muted.has(event.key) ? [] : recipients.map(({ id }) => id),
      },
    });
    const keys: string[] = [];
    const channel = smsChannel<Week>({
      ...{ message: () => ({ key: 'sms.week' }), translate: () => String },
      transport: {
        name: 'dedupes',
        // It takes the text, and its first answer never arrives.
        send: ({ to, idempotencyKey }) => {
          keys.push(idempotencyKey);
          return keys.length === 1
            ? Promise.reject(new Error('no answer'))
            : Promise.resolve({ transport: 'dedupes', id: 'x', to, idempotencyKey });
        },
      },
    });
    const handle = weekly(channel, '15m');
    const recipients = [{ id: 'ana', to: '+4915112345678' }];
    const runs = ['52', '53'].map((week) => ({
      run: driver<Week>({ runId: week }),
      payload: { params: { orgId: 'org-a', week }, recipients },
    }));
    for (const { run, payload } of runs) await run.once(handle, payload);
    const [first] = runs;
    if (first === undefined) return expect.unreachable('the run that opened the window');
    await expect(first.run.once(handle, first.payload)).rejects.toThrow('X_NOTIFY');
    muted.add('week:53');
    expect(await first.run.finish(handle, first.payload)).toMatchObject({ delivered: 1 });
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  test('a run the last release began goes on under the window it had opened', async () => {
    const digest = memoryDigestStore();
    installNotifyStores({ ledger: memoryDeliveryLedger(), digest });
    const told: string[] = [];
    const handle = weekly(
      deliveryChannel<Week>('email', ({ event }) => void told.push(event.key)),
      '15m',
    );
    const store = memoryStepStore();
    const run = driver<Week>({ runId: 'old', store });
    const { params, recipients } = payloadOf('org-a');
    const at = run.clock.now();
    // What 33.4 wrote for it: no tenant in the `open` step, and the group as the app says it.
    const step = { status: 'completed', startedAt: 1, completedAt: 1, attempts: 1 } as const;
    await store.put({
      ...step,
      runId: 'old',
      name: 'open',
      output: { at: at.getTime(), recipients },
    });
    const slot = { recipient: 'ana', notifier: 'weekly', channel: 'email', group: 'weekly' };
    const event = { notifier: 'weekly', key: 'week:52', params, at };
    await digest.append({ slot, event, windowMs: 900_000, now: at, appender: 'old:ana' });
    await run.finish(handle, { params, recipients });
    expect(told).toEqual(['week:52']);
  });
});
