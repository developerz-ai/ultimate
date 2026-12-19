// billingEventsReceiver, unit: the vendor's bytes through the real pipeline on the in-memory queue.
// What is worth failing on is Postly's half — the secret list, the event read out of SIGNED data
// and the code that replaces a parser message — never the framework's route, which
// `@ultimat3/jobs` pins itself.
import { hmac } from '@ultimat3/core';
import { defineHttpConfig, httpPipeline, httpRouter } from '@ultimat3/http';
import { describe, expect, test, testName } from '@ultimat3/testing';
import { BILLING_EVENTS_PATH, billingEventsReceiver } from './billing-events-receiver';

/** `whsec_` + base64 key bytes, as the vendor's dashboard shows a Standard Webhooks secret. */
const SECRET = `whsec_${btoa('billing-unit-secret-key-24')}`;
const RETIRED = `whsec_${btoa('billing-retired-secret-key')}`;

/** The vendor's rotation: the live secret first, the retired one still accepted beside it. */
const withSecrets = async (secrets: string, run: () => Promise<void>): Promise<void> => {
  const before = Bun.env['BILLING_WEBHOOK_SECRET'];
  Bun.env['BILLING_WEBHOOK_SECRET'] = secrets;
  try {
    await run();
  } finally {
    if (before === undefined) delete Bun.env['BILLING_WEBHOOK_SECRET'];
    else Bun.env['BILLING_WEBHOOK_SECRET'] = before;
  }
};

/** The Standard Webhooks headers a vendor sends: `v1,` + base64 HMAC over `id.timestamp.body`. */
const sign = (body: string, secret = SECRET, id = 'msg_unit'): Record<string, string> => {
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const key = Uint8Array.from(atob(secret.slice('whsec_'.length)), (char) => char.charCodeAt(0));
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${hmac('sha256', key, `${id}.${timestamp}.${body}`, 'base64')}`,
  };
};

const deliver = (body: string, headers: Record<string, string>): Promise<Response> =>
  httpPipeline({
    table: httpRouter(billingEventsReceiver.routes()),
    config: defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false }),
  }).handle(
    new Request(`http://localhost${BILLING_EVENTS_PATH}`, {
      method: 'POST',
      headers,
      body,
    }),
    { role: 'web' },
  );

describe(testName('unit', 'billingEventsReceiver'), () => {
  test('an event signed under the retired secret is queued, then handled from its payload', ({
    runJobs,
  }) =>
    withSecrets(`${SECRET},${RETIRED}`, async () => {
      const body = '{"id":"evt_unit","type":"invoice.paid","invoice":"in_unit"}';
      const response = await deliver(body, sign(body, RETIRED));
      // The signed webhook-id is the event id — the dedupe key no replay can choose.
      expect(await response.json()).toEqual({ ok: true, eventId: 'msg_unit', deduped: false });
      const trace = await runJobs.drain();
      expect(trace.executions.map((run) => [run.outcome, run.result])).toEqual([
        ['completed', { eventId: 'msg_unit', type: 'invoice.paid', invoice: 'in_unit' }],
      ]);
    }));

  test('a signed body missing a field is refused by Postly’s code, and nothing is queued', ({
    runJobs,
  }) =>
    withSecrets(SECRET, async () => {
      const body = '{"id":"evt_short","type":"invoice.paid"}';
      const response = await deliver(body, sign(body));
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe('X_BILLING_EVENT_UNREADABLE');
      expect(await runJobs.depth(billingEventsReceiver)).toBe(0);
    }));

  test('with no secret set, the delivery is refused before any mac is computed', ({ runJobs }) =>
    withSecrets('', async () => {
      const body = '{"id":"evt_unset","type":"invoice.paid","invoice":"in_unset"}';
      const response = await deliver(body, sign(body));
      expect((await response.json()).code).toBe('X_CONFIG_INVALID');
      expect(await runJobs.depth(billingEventsReceiver)).toBe(0);
    }));
});
