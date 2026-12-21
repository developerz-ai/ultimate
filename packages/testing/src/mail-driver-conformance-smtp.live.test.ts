// The shipped smtp driver against a REAL SMTP server (#1778): Mailpit from
// docker/docker-compose.test.yml, which requires STARTTLS and advertises AUTH only once it has
// run — so every send that lands here crossed a completed, VERIFIED TLS handshake and a real AUTH
// exchange, the two things `mail-driver-conformance-fixture.ts`'s fake session cannot show.
//
//   docker compose -f docker/docker-compose.test.yml up -d --wait mailpit
//   TEST_SMTP_URL=smtp://ultimate:ultimate-smtp@127.0.0.1:11025 \
//     bun test ./packages/testing/src/mail-driver-conformance-smtp.live.test.ts

import { expect } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { smtpMailDriver } from '@ultimat3/mail';
import { conformanceMail, MAIL_DRIVER_CHECKS } from './mail-driver-conformance';
import { FIXTURE_FROM } from './mail-driver-conformance-fixture';
import { liveTest } from './test-types';

const OPTIONS = { needs: ['smtp'], timeoutMs: 30_000 } as const;

const urlOf = (): string => Bun.env['TEST_SMTP_URL'] ?? '';

const decoder = new TextDecoder();

/**
 * The certificate the server presents after STARTTLS, as PEM — read with verification OFF, once,
 * so the driver's own handshake can then trust exactly it and nothing else. Mailpit mints a fresh
 * self-signed one per start (`sans:`), so there is no file on the host to read it from.
 */
async function presentedCertificate(url: string): Promise<string> {
  const { hostname, port } = new URL(url);
  const done = Promise.withResolvers<Uint8Array>();
  let said = '';
  let stage: 'greeting' | 'ehlo' | 'starttls' | 'tls' = 'greeting';
  const fail = (_: unknown, error: Error): void => done.reject(error);
  await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data(socket, chunk) {
        said += decoder.decode(chunk);
        // A reply is whole once a line has a space after its code: `250 ` ends a multi-line one.
        if (!/^\d{3} [^\n]*\r\n/m.test(said)) return;
        said = '';
        if (stage === 'greeting') {
          stage = 'ehlo';
          socket.write('EHLO probe.test\r\n');
        } else if (stage === 'ehlo') {
          stage = 'starttls';
          socket.write('STARTTLS\r\n');
        } else if (stage === 'starttls') {
          stage = 'tls';
          socket.upgradeTLS({
            tls: { rejectUnauthorized: false, serverName: hostname },
            socket: {
              handshake(tls) {
                const raw = tls.getPeerCertificate()?.raw;
                if (raw === undefined) done.reject(new TypeError('no peer certificate'));
                else done.resolve(new Uint8Array(raw));
                tls.end();
              },
              data: () => undefined,
              error: fail,
            },
          });
        }
      },
      error: fail,
    },
  });
  const der = (await done.promise).toBase64();
  return `-----BEGIN CERTIFICATE-----\n${der.match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----\n`;
}

/** The driver as an app builds it, over `Bun.connect`, trusting the server's certificate. */
const driverFor = async (url = urlOf()) =>
  smtpMailDriver({ url, from: FIXTURE_FROM, ca: await presentedCertificate(urlOf()) });

const codeAndStage = async (send: Promise<unknown>): Promise<readonly unknown[]> => {
  try {
    await send;
  } catch (error) {
    if (!isUltimateError(error)) throw error;
    return [error.code, error.meta?.['stage']];
  }
  return expect.unreachable('expected the server to refuse the send');
};

for (const check of MAIL_DRIVER_CHECKS) {
  liveTest(
    `smtp over STARTTLS and AUTH · ${check.name}`,
    async () => {
      await check.run(await driverFor());
    },
    OPTIONS,
  );
}

liveTest(
  'the handshake is verified: the system roots alone refuse the server',
  async () => {
    const driver = smtpMailDriver({ url: urlOf(), from: FIXTURE_FROM });
    expect(await codeAndStage(driver.send(conformanceMail()))).toEqual([
      'X_MAIL_SEND_FAILED',
      'starttls',
    ]);
  },
  OPTIONS,
);

liveTest(
  'AUTH is load-bearing: a wrong password is refused at auth',
  async () => {
    const wrong = new URL(urlOf());
    wrong.password = 'not-the-password';
    const driver = await driverFor(wrong.href);
    expect(await codeAndStage(driver.send(conformanceMail()))).toEqual([
      'X_MAIL_SEND_FAILED',
      'auth',
    ]);
  },
  OPTIONS,
);

liveTest(
  'AUTH is required: a session that never authenticates sends nothing',
  async () => {
    const anonymous = new URL(urlOf());
    anonymous.username = '';
    anonymous.password = '';
    const driver = await driverFor(anonymous.href);
    expect(await codeAndStage(driver.send(conformanceMail()))).toEqual([
      'X_MAIL_SEND_FAILED',
      'from',
    ]);
  },
  OPTIONS,
);
