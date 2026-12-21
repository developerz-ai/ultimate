// `http2()` over a REAL TLS listener that speaks both HTTP/2 and HTTP/1.1: the protocol the server
// saw negotiated is h2, not merely that a fake `fetch` was handed `protocol: 'http2'`. APNs answers
// an HTTP/1.1 request with a malformed response, so a runtime that dropped the option would fail
// every iOS push while `native-push.test.ts` stayed green. Measured on Bun 1.5.0: Bun's `fetch`
// negotiates h2 over ALPN when asked, and HTTP/1.1 when not.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: `Bun.serve` speaks HTTP/1.1 only (Bun 1.5.0: a `protocol: 'http2'` fetch to it is refused
// with HTTP2Unsupported), so the one h2 server a test can open in-process is node:http2's.
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import { markListening } from '@ultimat3/core';
import type { OutboundFetch } from '@ultimat3/core/outbound';
// A test-only fixture core does not export: one minter for every TLS test, not a copy per package.
import { selfSignedCert } from '../../core/src/tls-cert-fixture';
import { http2, platformFetch } from './native-transport';

let cert = '';
let server: Http2SecureServer | undefined;
let origin = '';
let unannounce = (): void => undefined;
/** The HTTP version each request arrived over, as the server parsed it: `'2.0'` or `'1.1'`. */
const versions: string[] = [];

beforeAll(async () => {
  const minted = await selfSignedCert('localhost');
  cert = minted.cert;
  // `allowHTTP1`: the listener answers either protocol, so a client that fails to ask for h2 is
  // SEEN as HTTP/1.1 rather than refused at the handshake — the verdict reads the version.
  const listening = createSecureServer({ key: minted.key, cert, allowHTTP1: true }, (req, res) => {
    versions.push(req.httpVersion);
    res.end('{}');
  });
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  server = listening;
  const address = listening.address();
  origin = `https://localhost:${typeof address === 'object' && address ? address.port : 0}`;
  // A server this process opened is not egress: announced, the sealed `fetch` lets it through.
  unannounce = markListening(origin);
});

afterAll(async () => {
  unannounce();
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
});

/** The platform's own `fetch` (what `nativePush()` ships), trusting only this run's root. */
const trusting: OutboundFetch = (url, init) =>
  platformFetch(url, Object.assign({}, init, { tls: { ...init.tls, ca: cert } }));

const versionOf = async (send: OutboundFetch): Promise<string | undefined> => {
  versions.length = 0;
  const response = await send(`${origin}/3/device/ab`, { method: 'POST', body: '{}' });
  await response.text();
  return versions[0];
};

describe('unit · http2() — the protocol actually negotiated', () => {
  test('an APNs hop arrives over HTTP/2', async () => {
    expect(await versionOf(http2(trusting))).toBe('2.0');
  });

  test('the same listener sees HTTP/1.1 from a hop that does not ask — the verdict can fail', async () => {
    expect(await versionOf(trusting)).toBe('1.1');
  });
});
