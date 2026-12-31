// One delivery's answer is its status: the body behind it is let go of at once.

import { expect, test } from 'bun:test';
import { attemptDelivery } from './webhook-attempt';

test('an answer body nobody reads is given back with the attempt, whatever its status', async () => {
  for (const status of [200, 503]) {
    let dropped = false;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1)),
      cancel: () => {
        dropped = true;
      },
    });
    const outcome = await attemptDelivery(
      () => Promise.resolve(new Response(endless, { status })),
      { id: 'ep_1', url: 'https://hooks.example.test/in' },
      { url: 'https://203.0.113.7/in', host: 'hooks.example.test' },
      {
        eventId: 'evt_1',
        topic: 'order.paid',
        body: '{}',
        secret: 'k'.repeat(32),
        timestampSeconds: 1,
      },
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: status === 200, status });
    expect(dropped).toBe(true);
  }
});
