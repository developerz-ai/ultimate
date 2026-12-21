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
// A test-only fixture core does not export: one minter for every TLS test, not a copy per package.
import { selfSignedCert } from '../../core/src/tls-cert-fixture';
import { conformanceMail, MAIL_DRIVER_CHECKS } from './mail-driver-conformance';
import { FIXTURE_FROM } from './mail-driver-conformance-fixture';
import { presentedCertificate } from './mail-driver-conformance-smtp-fixture';
import { liveTest } from './test-types';

const OPTIONS = { needs: ['smtp'], timeoutMs: 30_000 } as const;

const urlOf = (): string => Bun.env['TEST_SMTP_URL'] ?? '';

/** One probe for the whole file: the server presents the same certificate to every session. */
let presented: Promise<string> | undefined;
const serverCertificate = (): Promise<string> => {
  presented ??= presentedCertificate(urlOf());
  return presented;
};

/** The driver as an app builds it, over `Bun.connect`, trusting the server's certificate. */
const driverFor = async (url = urlOf()) =>
  smtpMailDriver({ url, from: FIXTURE_FROM, ca: await serverCertificate() });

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

liveTest(
  'the handshake is verified against the GIVEN root: an unrelated valid one is refused',
  async () => {
    // A well-formed root for the very name the server's certificate carries, that signed nothing
    // the server presents: a `ca` path that accepted any certificate would send.
    const unrelated = await selfSignedCert('localhost');
    const driver = smtpMailDriver({ url: urlOf(), from: FIXTURE_FROM, ca: unrelated.cert });
    expect(await codeAndStage(driver.send(conformanceMail()))).toEqual([
      'X_MAIL_SEND_FAILED',
      'starttls',
    ]);
  },
  OPTIONS,
);
