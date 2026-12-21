// An APNs push over a REAL TLS listener that speaks both HTTP/2 and HTTP/1.1: the protocol the
// server saw negotiated is h2, not merely that a fake `fetch` was handed `protocol: 'http2'`. APNs
// answers an HTTP/1.1 request with a malformed response, so a runtime that dropped the option —
// or a sender that stopped asking — would fail every iOS push while `native-push.test.ts` stayed
// green. Measured on Bun 1.5.0: Bun's `fetch` negotiates h2 over ALPN when asked, HTTP/1.1 when not.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: `Bun.serve` speaks HTTP/1.1 only (Bun 1.5.0: a `protocol: 'http2'` fetch to it is refused
// with HTTP2Unsupported), so the one h2 server a test can open in-process is node:http2's.
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import { frozenClock, markListening } from '@ultimat3/core';
import type { OutboundFetch } from '@ultimat3/core/outbound';
// A test-only fixture core does not export: one minter for every TLS test, not a copy per package.
import { selfSignedCert } from '../../core/src/tls-cert-fixture';
import { nativePush } from './native-push';
import { providerKeys } from './native-push-fixture';
import { platformFetch } from './native-transport';
import { memoryPushDeviceStore } from './push-device';

const APNS_ORIGIN = 'https://api.push.apple.com';
/** The name the certificate is for, presented as SNI to the IPv4 loopback — no resolver involved. */
const NAME = 'localhost';

let cert = '';
let server: Http2SecureServer | undefined;
let origin = '';
let unannounce = (): void => undefined;
/** Each request as the server parsed it: the HTTP version and the path. */
const seen: { readonly version: string; readonly path: string }[] = [];

beforeAll(async () => {
  const minted = await selfSignedCert(NAME);
  cert = minted.cert;
  // `allowHTTP1`: the listener answers either protocol, so a client that fails to ask for h2 is
  // SEEN as HTTP/1.1 rather than refused at the handshake — the verdict reads the version.
  const listening = createSecureServer({ key: minted.key, cert, allowHTTP1: true }, (req, res) => {
    seen.push({ version: req.httpVersion, path: req.url });
    res.end();
  });
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  server = listening;
  const address = listening.address();
  origin = `https://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  // A server this process opened is not egress: announced, the sealed `fetch` lets it through.
  unannounce = markListening(origin);
});

afterAll(async () => {
  unannounce();
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
});

/**
 * The platform's own `fetch` (what `nativePush()` ships), with only the DESTINATION moved to the
 * loopback listener and this run's root trusted for the certificate's name. The init — protocol
 * included — is whatever the sender built.
 */
const toListener: OutboundFetch = (url, init) =>
  platformFetch(
    url.replace(APNS_ORIGIN, origin),
    Object.assign({}, init, { tls: { ...init.tls, serverName: NAME, ca: cert } }),
  );

describe('unit · APNs — the protocol actually negotiated', () => {
  test('a push to an iOS device arrives over HTTP/2, the sender choosing the protocol', async () => {
    seen.length = 0;
    const keys = await providerKeys();
    const devices = memoryPushDeviceStore();
    const token = 'ab'.repeat(32);
    await devices.save({
      platform: 'ios',
      token,
      actorId: 'ana',
      locale: 'en',
      timeZone: 'UTC',
      createdAt: 0,
    });
    const pusher = nativePush({
      devices,
      apns: { teamId: 'TEAM123456', keyId: 'KEY1234567', topic: 'com.postly.app' },
      fetch: toListener,
      env: keys.env,
      clock: frozenClock('2026-11-06T09:00:00Z'),
      translate: () => (key) => key,
    });

    await pusher.send({
      to: 'ana',
      message: { titleKey: 'push.title', bodyKey: 'push.body', url: '/' },
      signal: new AbortController().signal,
    });

    expect(seen).toEqual([{ version: '2.0', path: `/3/device/${token}` }]);
  });

  test('the same listener sees HTTP/1.1 from a hop that does not ask — the verdict can fail', async () => {
    seen.length = 0;
    const response = await toListener(`${APNS_ORIGIN}/3/device/ab`, { method: 'POST' });
    await response.text();
    expect(seen.map((request) => request.version)).toEqual(['1.1']);
  });
});
