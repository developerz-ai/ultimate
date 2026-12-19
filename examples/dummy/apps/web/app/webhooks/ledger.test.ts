/**
 * unit — `postlyWebhookLedger` over the in-memory driver: the consecutive-failure count the
 * mechanism disables on, read from the app's own `webhook_deliveries`, and a disable that keeps
 * the FIRST reason. The two facts a delivery's `disableAfter` stands on.
 */

import { afterAll, expect, test } from 'bun:test';
import { db, driver } from '@postly/db';
import { ctxOf, runWithContext, userActor } from '@ultimat3/core';
import type { WebhookAttempt } from '@ultimat3/jobs';
import { postlyWebhookLedger } from './ledger';
import { countAttempt, insertEndpoint } from './repo';

// Ids from this file's own range (`…b0…`): bun runs several files over one in-memory driver.
let issued = 0;
const nextId = (): string => {
  issued += 1;
  return `00000000-0000-4000-8000-b0${String(issued).padStart(10, '0')}`;
};

afterAll(() => {
  driver.reset?.();
});

/**
 * Inside the org, as a delivery runs: the handle scopes every read to the actor's org and refuses
 * one with none (`X_TENANCY_UNSCOPED`) — the ledger names no org, exactly as its seam does not.
 */
const inOrg = <T>(orgId: string, fn: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ role: 'worker', actor: userActor({ id: 'worker', orgId }) }), fn);

const anEndpoint = () => {
  const orgId = nextId();
  return inOrg(orgId, () =>
    insertEndpoint({ orgId, slot: '1', url: 'https://hooks.example.test/in', secret: 'whsec' }),
  );
};

const attempt = (endpointId: string, ok: boolean, at: number): WebhookAttempt => ({
  webhook: 'posts.published.webhook',
  endpointId,
  eventId: 'evt',
  topic: 'post.published',
  attempt: 1,
  ok,
  status: ok ? 200 : 503,
  at,
  durationMs: 12.6,
  ...(ok ? {} : { error: 'the receiver answered 503' }),
});

test('failures count up in a row, a success resets the count, and every attempt is a row', async () => {
  const endpoint = await anEndpoint();
  await inOrg(endpoint.orgId, async () => {
    const counts = [];
    counts.push(await postlyWebhookLedger.record(attempt(endpoint.id, false, 1_000)));
    counts.push(await postlyWebhookLedger.record(attempt(endpoint.id, false, 2_000)));
    counts.push(await postlyWebhookLedger.record(attempt(endpoint.id, true, 3_000)));
    counts.push(await postlyWebhookLedger.record(attempt(endpoint.id, false, 4_000)));

    expect(counts).toEqual([1, 2, 0, 1]);
    const rows = await db.webhookDeliveries.where({ endpointId: endpoint.id }).all();
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.orgId === endpoint.orgId)).toBe(true);
  });
});

test('one endpoint’s failures are not another’s', async () => {
  const failing = await anEndpoint();
  await inOrg(failing.orgId, async () => {
    await postlyWebhookLedger.record(attempt(failing.id, false, 1_000));
    await postlyWebhookLedger.record(attempt(failing.id, false, 2_000));
  });
  const healthy = await anEndpoint();
  await inOrg(healthy.orgId, async () => {
    expect(await postlyWebhookLedger.record(attempt(healthy.id, false, 3_000))).toBe(1);
  });
});

test('disable switches the endpoint off once, and keeps the reason that did it', async () => {
  const endpoint = await anEndpoint();
  await inOrg(endpoint.orgId, async () => {
    expect(await postlyWebhookLedger.isDisabled(endpoint.id)).toBe(false);

    await postlyWebhookLedger.disable(endpoint.id, '10 consecutive failed deliveries');
    await postlyWebhookLedger.disable(endpoint.id, 'a late attempt repeating the verdict');

    expect(await postlyWebhookLedger.isDisabled(endpoint.id)).toBe(true);
    const row = await db.webhookEndpoints.where({ id: endpoint.id }).one();
    expect(row?.disabledReason).toBe('10 consecutive failed deliveries');
  });
});

test('an attempt that loses its number to a concurrent one re-reads, and neither failure is lost', async () => {
  const endpoint = await anEndpoint();
  await inOrg(endpoint.orgId, async () => {
    // The race, made deterministic: between this attempt's read of the history (empty) and its
    // write, a concurrent failed delivery to the same endpoint counts and lands as row 1. Started
    // HERE, outside the attempt, so it runs in its own scope as a concurrent delivery does — a
    // write begun inside the attempt's hook would join the attempt's transaction instead.
    const handle = db.webhookDeliveries;
    const insert = handle.insert;
    type Row = Parameters<typeof insert>[0];
    let race = (_row: Row): void => undefined;
    const concurrent = new Promise<Row>((open) => (race = open)).then(async (row) => {
      const counted = await countAttempt(endpoint.id, false);
      await insert({
        ...row,
        eventId: 'evt-concurrent',
        consecutiveFailures: counted?.consecutiveFailures ?? 0,
      });
    });
    let raced = false;
    handle.insert = async (row, options) => {
      if (!raced) {
        raced = true;
        race(row);
        await concurrent;
      }
      return insert(row, options);
    };
    try {
      // This attempt counted first (1); the concurrent one counted on top of it (2).
      expect(await postlyWebhookLedger.record(attempt(endpoint.id, false, 1_000))).toBe(1);
    } finally {
      handle.insert = insert;
    }
    // The endpoint holds both failures, and the losing attempt took the next number.
    expect((await db.webhookEndpoints.where({ id: endpoint.id }).one())?.consecutiveFailures).toBe(
      2,
    );
    const rows = await db.webhookDeliveries.where({ endpointId: endpoint.id }).all();
    expect(rows.map((row) => [row.seq, row.consecutiveFailures]).sort()).toEqual([
      [1, 2],
      [2, 1],
    ]);
  });
});

test('an attempt whose row fails to land is not counted: the retry counts it once', async () => {
  const endpoint = await anEndpoint();
  await inOrg(endpoint.orgId, async () => {
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 1_000));
    // The delivery row's write fails after the count moved — a database error, or the seq race
    // lost every time. The job retries the attempt, so a count left behind is counted twice.
    const handle = db.webhookDeliveries;
    const insert = handle.insert;
    handle.insert = () => Promise.reject(new TypeError('the connection dropped'));
    try {
      await expect(postlyWebhookLedger.record(attempt(endpoint.id, false, 2_000))).rejects.toThrow(
        'the connection dropped',
      );
    } finally {
      handle.insert = insert;
    }
    const counted = async () =>
      (await db.webhookEndpoints.where({ id: endpoint.id }).one())?.consecutiveFailures;
    expect(await counted()).toBe(1);
    // The retry of that same attempt: counted once, on top of the first failure.
    expect(await postlyWebhookLedger.record(attempt(endpoint.id, false, 2_000))).toBe(2);
    expect(await counted()).toBe(2);
  });
});

test('a disable whose count has since dropped below atLeast leaves the endpoint on', async () => {
  const endpoint = await anEndpoint();
  await inOrg(endpoint.orgId, async () => {
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 1_000));
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 2_000));
    // A concurrent delivery landed after the failing attempt read 2: the endpoint is healthy.
    await postlyWebhookLedger.record(attempt(endpoint.id, true, 3_000));
    await postlyWebhookLedger.disable(endpoint.id, 'stale verdict', { atLeast: 2 });
    expect(await postlyWebhookLedger.isDisabled(endpoint.id)).toBe(false);
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 4_000));
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 5_000));
    await postlyWebhookLedger.disable(endpoint.id, '2 in a row', { atLeast: 2 });
    expect(await postlyWebhookLedger.isDisabled(endpoint.id)).toBe(true);
  });
});

test('a success landing between the failing attempt and its disable keeps the endpoint on', async () => {
  const endpoint = await anEndpoint();
  await inOrg(endpoint.orgId, async () => {
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 1_000));
    await postlyWebhookLedger.record(attempt(endpoint.id, false, 2_000));
    // The race, made deterministic: the disable's WRITE meets a delivery that succeeded after the
    // failing attempt crossed `atLeast`. Injected at the write itself, so a disable that read the
    // count first and wrote second disables a healthy endpoint; one statement cannot.
    const handle = db.webhookEndpoints;
    const where = handle.where;
    let landed = false;
    const arm = <B extends object>(builder: B): B =>
      new Proxy(builder, {
        get(target, key, receiver) {
          const value: unknown = Reflect.get(target, key, receiver);
          if (typeof value !== 'function') return value;
          if (key === 'updateAll') {
            return async (patch: { readonly disabledReason?: unknown }, ...rest: unknown[]) => {
              if (!landed && patch.disabledReason !== undefined) {
                landed = true;
                await postlyWebhookLedger.record(attempt(endpoint.id, true, 3_000));
              }
              return value.call(target, patch, ...rest);
            };
          }
          return (...args: unknown[]) => {
            const next: unknown = value.apply(target, args);
            return typeof next === 'object' && next !== null && 'updateAll' in next
              ? arm(next)
              : next;
          };
        },
      });
    handle.where = ((filter: Parameters<typeof where>[0]) =>
      arm(where.call(handle, filter))) as typeof where;
    try {
      await postlyWebhookLedger.disable(endpoint.id, 'stale verdict', { atLeast: 2 });
    } finally {
      handle.where = where;
    }
    expect(landed).toBe(true);
    expect(await postlyWebhookLedger.isDisabled(endpoint.id)).toBe(false);
  });
});
