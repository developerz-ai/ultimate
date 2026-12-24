// `isMailbox` against a real SMTP server: what it calls a mailbox is delivered, and what it calls
// none is refused before `RCPT TO:`. `TEST_SMTP_URL` is Mailpit from docker/docker-compose.test.yml.
// Here and not beside the rule: trusting that server needs this package's TLS fixture.

import { describe, expect, test } from 'bun:test';
import { stringField } from '@ultimat3/core';
import { smtpMailDriver } from '@ultimat3/mail';
// The rule under test, which mail does not export: its memory driver is the one that asks it.
import { isMailbox } from '../../mail/src/recipient-shape';
import { presentedCertificate } from './mail-driver-conformance-smtp-fixture';

const url = Bun.env['TEST_SMTP_URL'];

const ADDRESSES = [
  ...['ada@x.test', 'Ada <ada@x.test>', 'Doe, Ada <ada@x.test>', 'ada+tag@mail.x.test'],
  ...['root@localhost', '"ada lovelace"@x.test'],
  ...['', 'ada', 'ada@', '@x.test', ' ada@x.test', 'a da@x.test', 'a@b@x.test'],
  ...['a@x.test, b@x.test', 'a@x.test;b@x.test'],
];

describe.skipIf(url === undefined)('live · a real SMTP server', () => {
  test.each(ADDRESSES)(
    'agrees about %p',
    async (address) => {
      const ca = await presentedCertificate(url ?? '');
      const driver = smtpMailDriver({ url: url ?? '', from: 'no-reply@postly.test', ca });
      const answer = await driver
        .send({
          mailId: 'shape',
          to: [address],
          subject: 'Hi',
          html: '<p>Hi</p>',
          text: 'Hi',
          locale: 'en',
          tz: 'UTC',
        })
        .then(
          () => 'delivered',
          (error: unknown) => stringField(error, 'code'),
        );
      expect(answer).toBe(isMailbox(address) ? 'delivered' : 'X_MAIL_ADDRESS_INVALID');
    },
    30_000,
  );
});
