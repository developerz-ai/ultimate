// Every order of two attempts, by pods of 33.4 and of this release, for two orgs that answer one key,
// over a real ledger and an SMS provider that dedupes: who is told nothing, and who is told twice. What a
// deploy costs is listed, with its reason; one order more, and a rule here got worse. Skips unless
// `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PgExecutor } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases, userActor } from '@ultimat3/core';
import type { JobHandle, StepStore } from '@ultimat3/jobs';
import { memoryStepStore, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { SQL } from 'bun';
import { installNotifyStores, resetNotifyStores } from './adapter';
import { DEFAULT_DELIVERY_RECLAIM_MS } from './ledger';
import { postgresDeliveryLedger, SQL_NOTIFY_DELIVERIES_TABLE } from './ledger-pg';
import { notifier } from './notifier';
import { driver, START } from './notify-fixture';
import type { NotifyPayload } from './plan';
import { CLAIM_BEFORE, SETTLE_BEFORE } from './release-before-fixture';
import { smsChannel, smsIdempotencyKey } from './sms-channel';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const PROBE_DB = probeDatabaseName('x_notify_deploy_live');

/** `died`: the provider took it and the pod ended there. `lost`: it took it, and its answer never came. */
const ENDS = ['sent', 'died', 'lost'] as const;
type End = (typeof ENDS)[number];
const UNANSWERED = ['died', 'lost'] as const;
type Org = 'a' | 'b';
interface Attempt {
  readonly pod: 'old' | 'new';
  readonly org: Org;
  readonly end: End;
}
interface Run {
  readonly store: StepStore;
  done: boolean;
}

const each = (pod: Attempt['pod'], org: Org, ends: readonly End[] = ENDS): readonly Attempt[] =>
  ends.map((end) => ({ pod, org, end }));
const said = (order: readonly Attempt[]): string =>
  order.map(({ pod, org, end }) => `${pod} ${org} ${end}`).join(', ');
const pairs = (first: readonly Attempt[], then: readonly Attempt[]): readonly string[] =>
  first.flatMap((one) => then.map((two) => said([one, two])));

/** Every one is lost on 33.4 alone too: it knows one row a key, whoever's it is, and one key at the provider. */
const LOST = [
  // A row 33.4 settled names no org, and is taken for whoever asks next.
  ...pairs(each('old', 'a', ['sent']), [...each('old', 'b'), ...each('new', 'b')]),
  ...pairs(each('new', 'a', ['sent']), each('old', 'b')),
  // Two texts 33.4 sent have one key at the provider.
  ...pairs(each('old', 'a', UNANSWERED), each('old', 'b', ['sent'])),
];
/** Taken with no answer, and tried again by a pod of the other release, which gives it a key of its own. */
const TWICE = [
  ...pairs(each('new', 'a', UNANSWERED), [...each('old', 'a'), ...each('old', 'b', UNANSWERED)]),
  ...pairs(each('old', 'a', UNANSWERED), [
    ...[...each('old', 'a', UNANSWERED), ...each('old', 'b', UNANSWERED)],
    ...[...each('new', 'a'), ...each('new', 'b')],
  ]),
];

const recipients = [{ id: 'ana', to: '+4915112345678' }];
const payloadOf = (orgId: Org) => ({ params: { orgId }, recipients });

afterAll(() => {
  resetNotifyStores();
  resetJobs();
});

describe.skipIf(!hasPostgres)('live · postgres · an SMS while pods of 33.4 still run', () => {
  let admin: SQL;
  let sql: SQL;
  /** The attempt under way, and what reached a phone. */
  let now: Attempt = { pod: 'new', org: 'a', end: 'sent' };
  let dead = false;
  let taken = new Set<string>();
  let texts: Org[] = [];
  let handle: JobHandle<NotifyPayload<{ orgId: Org }>>;

  /** Whether the provider's answer arrives. It takes the text either way. */
  const provider = (key: string): boolean => {
    if (!taken.has(key)) texts.push(now.org);
    taken.add(key);
    dead = now.end === 'died';
    return now.end === 'sent';
  };
  const executor: PgExecutor = {
    query: async <R>(text: string, params: readonly unknown[]) =>
      dead
        ? Promise.reject(new Error('the pod is gone'))
        : ((await sql.unsafe(text, [...params])) as R[]),
  };

  beforeAll(async () => {
    admin = new SQL({ url: url ?? '', max: 1 });
    // What a run that was cut off left on the server: its `afterAll` never came.
    await sweepProbeDatabases(
      { query: (text, params) => admin.unsafe(text, [...params]) },
      PROBE_DB,
    );
    await admin.unsafe(`create database ${PROBE_DB}`);
    const probe = new URL(url ?? '');
    probe.pathname = `/${PROBE_DB}`;
    sql = new SQL({ url: probe.toString(), max: 1 });
    await sql.unsafe(SQL_NOTIFY_DELIVERIES_TABLE);
    resetJobs();
    installNotifyStores({ ledger: postgresDeliveryLedger({ executor }) });
    handle = notifier<{ orgId: Org }>({
      name: 'weekly',
      input: t.object({ orgId: t.string }),
      tenant: ({ orgId }) => orgId,
      key: () => 'week:52',
      deliver: [
        {
          channel: smsChannel<{ orgId: Org }>({
            message: () => ({ key: 'sms.week' }),
            translate: () => String,
            transport: {
              name: 'dedupes',
              send: ({ to, idempotencyKey }) =>
                provider(idempotencyKey)
                  ? Promise.resolve({ transport: 'dedupes', id: 'x', to, idempotencyKey })
                  : Promise.reject(new Error('no answer')),
            },
          }),
        },
      ],
    } as Parameters<typeof notifier<{ orgId: Org }>>[0]);
  });

  afterAll(async () => {
    await sql?.close();
    await admin?.unsafe(`drop database if exists ${PROBE_DB} with (force)`);
    await admin?.close();
  });

  /** What a pod of 33.4 does with the run: whether it is over for it. */
  const onOld = async ({ store }: Run, org: Org, at: Date): Promise<boolean> => {
    if ((await store.get(org, 'open')) === undefined) {
      await store.put({
        ...{ status: 'completed', startedAt: 1, completedAt: 1, attempts: 1 },
        ...{ runId: org, name: 'open', output: { at: at.getTime(), recipients } },
      });
    }
    const id = crypto.randomUUID();
    const place = ['weekly', 'week:52', 'ana', 'sms'];
    const reclaim = new Date(at.getTime() - DEFAULT_DELIVERY_RECLAIM_MS);
    const owned = await sql.unsafe(CLAIM_BEFORE, [...place, at, id, reclaim]);
    if (owned.length === 0) {
      const [row] = await sql.unsafe(
        "select status from x_notify_deliveries where key = 'week:52'",
      );
      return row.status === 'sent';
    }
    if (!provider(smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana'))) {
      if (!dead) await sql.unsafe(SETTLE_BEFORE, [...place, 'failed', at, id]);
      return false;
    }
    await sql.unsafe(SETTLE_BEFORE, [...place, 'sent', at, id]);
    return true;
  };

  const onNew = async ({ store }: Run, org: Org, at: Date): Promise<boolean> => {
    const actor = userActor({ id: 'worker', orgId: org });
    const pod = driver<{ orgId: Org }>({ runId: org, store, actor });
    pod.clock.set(at.getTime());
    try {
      return (await pod.once(handle, payloadOf(org))) !== undefined;
    } catch {
      return false;
    }
  };

  /** The order, and then new pods alone until both runs are over: the texts that reached ana. */
  const deployed = async (order: readonly Attempt[]): Promise<readonly Org[]> => {
    await sql.unsafe('truncate x_notify_deliveries');
    [taken, texts] = [new Set(), []];
    const runs = new Map<Org, Run>();
    let tries = 0;
    const attempt = async (one: Attempt): Promise<void> => {
      const run = runs.get(one.org) ?? { store: memoryStepStore(), done: false };
      runs.set(one.org, run);
      tries += 1;
      if (run.done) return;
      [now, dead] = [one, false];
      // Each past the reclaim window of the one before.
      const at = new Date(START + tries * (DEFAULT_DELIVERY_RECLAIM_MS + 60_000));
      run.done = await (one.pod === 'old' ? onOld : onNew)(run, one.org, at);
      dead = false;
    };
    for (const one of order) await attempt(one);
    for (const [org, run] of runs) {
      for (let retry = 0; retry < 5 && !run.done; retry += 1) {
        await attempt({ pod: 'new', org, end: 'sent' });
      }
      expect(run.done).toBe(true);
    }
    return texts;
  };

  test('a deploy loses no text but what 33.4 loses, and repeats one tried on pods of both', async () => {
    const found = { lost: [] as string[], twice: [] as string[] };
    for (const one of [...each('old', 'a'), ...each('new', 'a')]) {
      for (const two of (['old', 'new'] as const).flatMap((pod) =>
        (['a', 'b'] as const).flatMap((org) => each(pod, org)),
      )) {
        const told = await deployed([one, two]);
        const count = (org: Org) => told.filter((each) => each === org).length;
        const orgs = [...new Set([one.org, two.org])];
        if (orgs.some((org) => count(org) === 0)) found.lost.push(said([one, two]));
        if (orgs.some((org) => count(org) > 1)) found.twice.push(said([one, two]));
      }
    }
    expect(found.lost.toSorted()).toEqual(LOST.toSorted());
    expect(found.twice.toSorted()).toEqual(TWICE.toSorted());
    // Pods of this release alone lose and repeat nothing.
    expect([...LOST, ...TWICE].filter((order) => !order.includes('old'))).toEqual([]);
  }, 60_000);
});
