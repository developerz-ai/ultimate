// A request that came over a socket can be cloned after a wait, and both copies read whole. Bun locks
// the original when its route table answered, somebody looked at `.body`, and time passed since:
// a `Request` built in a test never shows it, so this one sends real ones.

import { afterAll, describe, expect, test } from 'bun:test';
import { resetLifecycle } from '@ultimat3/core';
import { defineHttpConfig } from './config';
import { jsonResponse } from './response';
import type { Route } from './router';
import { httpServer } from './server';

resetLifecycle();

const BODY = JSON.stringify({ note: 'x'.repeat(600) });

const copies = (path: string): Route => ({
  method: 'POST',
  path,
  meta: { name: path, auth: 'public' },
  handler: async (request) => {
    // A limiter that asks a database waits for a socket: a turn of the event loop, not a microtask.
    await new Promise((resolve) => setImmediate(resolve));
    const copy = await new Response(request.raw.clone().body).text();
    return jsonResponse({ copy, own: new TextDecoder().decode(await request.bodyBytes()) });
  },
});

const handle = httpServer({
  role: 'web',
  // The first is a key of Bun's route table; the second has a param, and comes in by `fetch`.
  routes: [copies('/copies'), copies('/copies/:id')],
  config: defineHttpConfig({
    rateLimit: { scope: 'process' },
    port: 0,
    hostname: '127.0.0.1',
    dev: false,
    buildId: null,
  }),
}).start();

afterAll(async () => {
  await handle.stop();
  resetLifecycle();
});

const chunked = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(BODY);
      controller.enqueue(bytes.slice(0, 100));
      controller.enqueue(bytes.slice(100));
      controller.close();
    },
  });

describe('a request cloned after a wait', () => {
  for (const path of ['/copies', '/copies/one']) {
    test.each([
      ['with a declared length', () => BODY],
      ['in chunks', chunked],
    ])(`${path}, sent %s: the copy and the original read whole`, async (_sent, body) => {
      const response = await fetch(`${handle.url()}${path}`, {
        method: 'POST',
        body: body(),
        headers: { accept: 'application/json', 'content-type': 'application/json' },
      });
      expect(await response.json()).toEqual({ copy: BODY, own: BODY });
      expect(response.status).toBe(200);
    });
  }
});
