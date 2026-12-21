// `smtpMailDriver({ ca })` over IMPLICIT TLS (`smtps://`), against a real `Bun.listen` TLS server:
// the given root verifies the handshake and the send lands, and an unrelated root is refused at
// `tls`. `smtp-socket-ca.test.ts` only records what is handed to `Bun.connect`, and the live
// Mailpit suite negotiates STARTTLS alone — so without this a runtime that ignored or refused `ca`
// on the implicit path would leave both green.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
// A test-only fixture core does not export: one minter for every TLS test, not a copy per package.
import { selfSignedCert } from '../../core/src/tls-cert-fixture';
import { smtpMailDriver } from './driver-smtp';

// The certificate names a host, not an address, so the listener binds and the driver dials the
// same name: one resolver answers both.
const NAME = 'localhost';
const FROM = 'Postly <no-reply@postly.test>';

let cert = '';
let listener: { readonly port: number; stop(closeActive?: boolean): void } | undefined;
const messages: string[] = [];

/** The smallest SMTP server that still accepts a message: greeting, EHLO, envelope, DATA, QUIT. */
const reply = (line: string): string | undefined => {
  if (line.startsWith('EHLO')) return '250-local.test\r\n250 SIZE 20000000\r\n';
  if (line === 'DATA') return '354 End data with <CR><LF>.<CR><LF>\r\n';
  if (line === 'QUIT') return '221 2.0.0 Bye\r\n';
  return '250 2.0.0 Ok\r\n';
};

beforeAll(async () => {
  const minted = await selfSignedCert(NAME);
  cert = minted.cert;
  const decoder = new TextDecoder();
  const buffers = new Map<unknown, { text: string; inData: boolean }>();
  listener = Bun.listen({
    hostname: NAME,
    port: 0,
    tls: { key: minted.key, cert: minted.cert },
    socket: {
      open(socket) {
        buffers.set(socket, { text: '', inData: false });
        socket.write('220 local.test ESMTP\r\n');
      },
      close(socket) {
        buffers.delete(socket);
      },
      data(socket, chunk) {
        const session = buffers.get(socket);
        if (session === undefined) return;
        session.text += decoder.decode(chunk);
        for (;;) {
          const end = session.text.indexOf(session.inData ? '\r\n.\r\n' : '\r\n');
          if (end === -1) return;
          if (session.inData) {
            messages.push(session.text.slice(0, end));
            session.text = session.text.slice(end + 5);
            session.inData = false;
            socket.write('250 2.0.0 Ok: queued\r\n');
            continue;
          }
          const line = session.text.slice(0, end);
          session.text = session.text.slice(end + 2);
          session.inData = line === 'DATA';
          socket.write(reply(line) ?? '');
          if (line === 'QUIT') socket.end();
        }
      },
    },
  });
});

afterAll(() => {
  listener?.stop(true);
});

const message = {
  mailId: 'implicit-tls',
  to: ['ada@example.test'],
  subject: 'Hi',
  html: '<p>Hi</p>',
  text: 'Hi',
  locale: 'en',
  tz: 'UTC',
};

const urlOf = (): string => `smtps://${NAME}:${String(listener?.port ?? 0)}`;

test('unit · smtps:// with the server’s own root verifies the handshake and the message lands', async () => {
  messages.length = 0;
  const driver = smtpMailDriver({ url: urlOf(), from: FROM, ca: cert });
  const result = await driver.send(message);
  expect(result.accepted).toEqual(['ada@example.test']);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain('Subject: Hi');
});

test('unit · smtps:// with an unrelated root is refused at tls, nothing sent', async () => {
  messages.length = 0;
  const unrelated = await selfSignedCert(NAME);
  const driver = smtpMailDriver({ url: urlOf(), from: FROM, ca: unrelated.cert });
  const refused = await driver.send(message).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(isUltimateError(refused) ? [refused.code, refused.meta?.['stage']] : refused).toEqual([
    'X_MAIL_SEND_FAILED',
    'tls',
  ]);
  expect(messages).toEqual([]);
});
