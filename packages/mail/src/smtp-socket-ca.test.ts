// `smtpMailDriver({ ca })`: a private root reaches the dial and BOTH handshakes — the implicit one
// an `smtps://` connection opens with and the STARTTLS upgrade — and its absence leaves Bun's
// system roots alone. The verified handshake itself, against a real server whose certificate no
// system root signs, is `mail-driver-conformance-smtp.live.test.ts` in `@ultimat3/testing`.

import { expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { smtpMailDriver } from './driver-smtp';
import type { SmtpTarget } from './smtp-client';
import {
  type BunConnect,
  type SocketHandlers,
  type SocketLike,
  smtpStreamOver,
} from './smtp-socket';

const CA = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
const TARGET: SmtpTarget = { host: 'mail.example.test', port: 587, tls: false, timeoutMs: 2_000 };

type ConnectTls = Parameters<BunConnect['connect']>[0]['tls'];
type UpgradeTls = Parameters<SocketLike['upgradeTLS']>[0]['tls'];

/** Records what the stream handed Bun: the dial's `tls` and the upgrade's. */
function recordingRuntime(): BunConnect & { dialed?: ConnectTls; upgraded?: UpgradeTls } {
  const socket: SocketLike = {
    write: (data) => data.length,
    end: () => undefined,
    upgradeTLS(options) {
      runtime.upgraded = options.tls;
      return [socket, socket];
    },
  };
  const runtime: BunConnect & { dialed?: ConnectTls; upgraded?: UpgradeTls } = {
    connect(options: { readonly tls: ConnectTls; readonly socket: SocketHandlers }) {
      runtime.dialed = options.tls;
      return Promise.resolve(socket);
    },
  };
  return runtime;
}

test('unit · a private root is the STARTTLS upgrade’s trust, the dial staying cleartext', async () => {
  const runtime = recordingRuntime();
  const stream = await smtpStreamOver(runtime, { ...TARGET, ca: CA });
  await stream.startTls();
  expect(runtime.dialed).toBe(false);
  expect(runtime.upgraded).toEqual({ serverName: 'mail.example.test', ca: CA });
});

test('unit · a private root is the implicit-TLS dial’s trust, named for the host', async () => {
  const runtime = recordingRuntime();
  await smtpStreamOver(runtime, { ...TARGET, port: 465, tls: true, ca: CA });
  expect(runtime.dialed).toEqual({ serverName: 'mail.example.test', ca: CA });
});

test('unit · no root given: the system roots, exactly as before', async () => {
  const runtime = recordingRuntime();
  const stream = await smtpStreamOver(runtime, TARGET);
  await stream.startTls();
  expect(runtime.upgraded).toEqual({ serverName: 'mail.example.test' });
  await smtpStreamOver(runtime, { ...TARGET, tls: true });
  expect(runtime.dialed).toBe(true);
});

test('unit · smtpMailDriver hands its ca to the connector, and none when unset', async () => {
  const seen: SmtpTarget[] = [];
  const connect = (target: SmtpTarget) => {
    seen.push(target);
    return Promise.reject(new TypeError('dial refused by the test'));
  };
  const from = 'Postly <no-reply@postly.test>';
  const message = {
    mailId: 'ca-probe',
    to: ['ada@example.test'],
    subject: 'Hi',
    html: '<p>Hi</p>',
    text: 'Hi',
    locale: 'en',
    tz: 'UTC',
  };
  for (const ca of [CA, undefined]) {
    const driver = smtpMailDriver({ url: 'smtp://mail.example.test:587', from, ca, connect });
    const refused = await driver.send(message).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isUltimateError(refused) ? refused.code : refused).toBe('X_MAIL_SEND_FAILED');
  }
  expect(seen.map((target) => target.ca)).toEqual([CA, undefined]);
  expect('ca' in (seen[1] ?? {})).toBe(false);
});
