// Capability URLs stay out of push failures, instrumentation and logs.
import { expect, test } from 'bun:test';
import { installLogSink, subscribe } from '@ultimat3/core';
import { outboundResponse } from '@ultimat3/core/outbound';
import { encodeBase64Url } from './push-bytes';
import { sendPushMessage } from './push-send';
import { generateVapidKeys, importVapidKeys } from './vapid';

const base = 'https://push.example.test';
const STUB_HOSTS = ['push.example.test'];
async function userAgent() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  return {
    keys: {
      p256dh: encodeBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
      auth: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}
async function codeOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return expect.unreachable('expected a refusal');
}

test.each([
  ['proxy resolver rejection', -1, 'X_OUTBOUND_PROXY_INVALID', 'X_OUTBOUND_PROXY_INVALID'],
  ['fetch rejection', 0, 'X_OUTBOUND_UNREACHABLE', 'X_PWA_PUSH_FAILED'],
  ['response stream failure', 201, 'X_OUTBOUND_UNREACHABLE', 'X_PWA_PUSH_FAILED'],
  ['provider refusal', 403, 'X_OUTBOUND_REFUSED', 'X_PWA_PUSH_REJECTED'],
  ['provider throttling', 429, 'X_OUTBOUND_THROTTLED', 'X_PWA_PUSH_FAILED'],
] as const)('%s redacts the endpoint', async (_, status, outboundCode, pushCode) => {
  const marker = 'synthetic-push-capability';
  const endpoint = `${base}/${marker}/device`;
  const vapid = await generateVapidKeys();
  const keys = await importVapidKeys(vapid);
  const ua = await userAgent();
  const dialled: string[] = [];
  const lines: string[] = [];
  const events: unknown[] = [];
  const releaseLog = installLogSink((line) => {
    lines.push(line);
  });
  const unsubscribe = subscribe('outbound.request', ({ payload }) => {
    if (payload.vendor === 'push') events.push(payload);
  });
  try {
    const failure = await codeOf(() =>
      status === -1
        ? outboundResponse(
            {
              url: endpoint,
              vendor: 'push',
              dial: 'named',
              method: 'POST',
              deadlineMs: 1000,
              proxy: (target) => {
                return Promise.reject(new TypeError(`proxy error at ${target.href}`));
              },
            },
            {},
            'origin-only',
          )
        : sendPushMessage({
            target: { endpoint, keys: ua.keys },
            pushHosts: STUB_HOSTS,
            plaintext: new Uint8Array(1),
            vapid: { keys, publicKey: vapid.publicKey, subject: 'mailto:a@b.c' },
            fetch: (async (input: string | URL | Request) => {
              const url = new Request(input).url;
              dialled.push(url);
              const error = new TypeError(`transport error at ${url}`);
              if (status === 0) return Promise.reject(error);
              if (status === 201) {
                const body = new ReadableStream<Uint8Array>({
                  start: (stream) => stream.error(error),
                });
                return new Response(body, { status });
              }
              return Response.json({ message: url }, { status, headers: { 'retry-after': '23' } });
            }) as typeof fetch,
          }),
    );
    expect(dialled).toEqual(status === -1 ? [] : [endpoint]);
    expect(lines.filter((line) => line.includes('outbound.attempt'))).toHaveLength(1);
    expect(events).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: outboundCode }) }),
    ]);
    expect(failure).toMatchObject({
      code: pushCode,
      ...(status === -1
        ? {}
        : {
            meta: {
              status: status < 400 ? null : status,
              ...(status === 429 && { retryAfterSeconds: 23 }),
            },
          }),
    });
    if (status === 0 || status === 201)
      expect(failure).toMatchObject({ cause: expect.stringContaining(outboundCode) });
    expect(JSON.stringify({ lines, events, failure })).not.toContain(marker);
  } finally {
    unsubscribe();
    releaseLog();
  }
});
