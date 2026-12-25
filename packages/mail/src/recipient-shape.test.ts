// An address no mail server takes is refused wherever this package reads one, whatever the driver:
// kept by the memory one, `to: ''` was a green test and a dead-lettered job, and a `replyTo` with no
// domain was delivered without a word.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isUltimateError, stringField } from '@ultimat3/core';
import { loadCatalog, registerCatalog } from '@ultimat3/i18n';
import type { JobRunArgs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installMailDriver, resetMailDriver } from './adapter';
import { blocks } from './blocks';
import { logMailDriver, type MailMessage } from './driver';
import { smtpMailDriver } from './driver-smtp';
import { addressRefusal, assertEnvelopeAddress } from './envelope-address';
import { sendMailJob } from './job';
import { defineMail, registeredMails, restoreMails, type SendOptions, send } from './mail';
import { addressSpec } from './mime';
import { isMailbox } from './recipient-shape';
import { ADDRESSES } from './recipient-shape-fixture';

const registered = registeredMails();
registerCatalog('en', loadCatalog({ shape: { subject: 'Hi', body: 'Hi' } }));
const shapeMail = defineMail({
  id: 'recipient-shape',
  subject: 'shape.subject',
  input: t.object({}),
  template: () => [blocks.paragraph('shape.body')],
});
afterAll(() => restoreMails(registered));

beforeEach(() => installMailDriver(logMailDriver()));
afterEach(() => resetMailDriver());

const message = (overrides: Partial<MailMessage>): MailMessage => ({
  mailId: 'welcome',
  to: ['ada@x.test'],
  subject: 'Hi',
  html: '<p>Hi</p>',
  text: 'Hi',
  locale: 'en',
  tz: 'UTC',
  ...overrides,
});

const sendWith = (options: Partial<SendOptions>): Promise<unknown> =>
  send(shapeMail, {}, { to: 'ada@x.test', locale: 'en', ...options });

/** The send job over a row, as a worker runs one it did not render. */
const runRow = async (row: MailMessage): Promise<unknown> => {
  const step = { run: (_name: string, body: () => unknown) => body() };
  return sendMailJob.run({
    input: sendMailJob.parse(row),
    step,
  } as unknown as JobRunArgs<MailMessage>);
};

/** The smtp driver over a server that takes every address, as a relay adding its own domain does. */
const smtp = (from: string) => {
  const replies = ['220 local.test ESMTP\r\n'];
  return smtpMailDriver({
    url: 'smtp://mail.test:587',
    from,
    allowInsecure: true,
    connect: async () => ({
      read: async () => replies.shift(),
      write: async (data) => {
        replies.push(data === 'DATA\r\n' ? '354 go on\r\n' : '250 ok\r\n');
      },
      startTls: async () => undefined,
      close: () => undefined,
    }),
  });
};

/** `taken`, or the code it was refused with and the reason beside it. */
async function verdictOf(run: () => unknown): Promise<string> {
  try {
    await run();
    return 'taken';
  } catch (error) {
    const reason = isUltimateError(error) ? stringField(error.meta, 'reason') : undefined;
    const code = stringField(error, 'code') ?? String(error);
    return reason === undefined ? code : `${code} ${reason}`;
  }
}

const NO_MAILBOX = 'X_MAIL_ADDRESS_INVALID no-mailbox';

/** Every place that reads an address, and what it answers one that is no mailbox. */
const PLACES: readonly (readonly [string, string, (address: string) => unknown])[] = [
  ['send() to', NO_MAILBOX, (address) => sendWith({ to: address })],
  ['send() cc', NO_MAILBOX, (address) => sendWith({ cc: [address] })],
  ['send() bcc', NO_MAILBOX, (address) => sendWith({ bcc: ['b@x.test', address] })],
  ['send() replyTo', NO_MAILBOX, (address) => sendWith({ replyTo: address })],
  ['a queued row, to', 'X_VALIDATION_FAILED', (address) => runRow(message({ to: [address] }))],
  [
    'a queued row, replyTo',
    'X_VALIDATION_FAILED',
    (address) => runRow(message({ replyTo: address })),
  ],
  [
    'the smtp driver, to',
    NO_MAILBOX,
    (address) => smtp('a@x.test').send(message({ to: [address] })),
  ],
  ['the smtp driver, from', NO_MAILBOX, (address) => smtp(address).send(message({}))],
];

describe('one answer to one address, at every place that reads it', () => {
  test.each(PLACES)('%s', async (place, refusal, run) => {
    for (const [address, verdict] of ADDRESSES) {
      const heard = await verdictOf(() => run(address));
      // A blank sender is refused when the driver is built, before there is an address to judge.
      const blank = place === 'the smtp driver, from' && address.trim() === '';
      if (verdict === 'taken') expect([address, heard]).toEqual([address, 'taken']);
      else if (verdict === 'warned')
        expect([address, heard]).toEqual([address, blank ? 'X_CONFIG_INVALID' : refusal]);
      else {
        expect([address, heard]).toEqual([
          address,
          expect.stringMatching(/^X_(?:MAIL_(?:ADDRESS|HEADER)_INVALID|VALIDATION_FAILED)\b/),
        ]);
        expect(heard).not.toContain('no-mailbox');
      }
    }
  });

  test('assertEnvelopeAddress, of a bare address', async () => {
    for (const [address, verdict] of ADDRESSES) {
      const heard = await verdictOf(() => assertEnvelopeAddress('recipient', address));
      const bracketed = /[<>]/.test(address);
      if (verdict === 'taken' && !bracketed) expect([address, heard]).toEqual([address, 'taken']);
      else if (verdict === 'warned' && !bracketed)
        expect([address, heard]).toEqual([address, NO_MAILBOX]);
      else expect([address, heard]).toEqual([address, expect.stringContaining('ADDRESS_INVALID')]);
    }
  });
});

test('an injection keeps its own reason', () => {
  expect(addressRefusal('ada\r\nRCPT TO:<x@x.test>')).toBe('injection');
  expect(addressRefusal('Ada <ada@x.test>')).toBeUndefined();
});

test('isMailbox says the same of an address as written and of the mailbox inside it', () => {
  for (const [address, verdict] of ADDRESSES) {
    if (verdict !== 'refused')
      expect([address, isMailbox(address)]).toEqual([address, verdict === 'taken']);
  }
  const units = ['a', '@', '<', '>', '"', ' ', ','];
  const disagree: string[] = [];
  let all = [''];
  for (let length = 1; length <= 6; length += 1) {
    all = all.flatMap((start) => units.map((unit) => start + unit));
    for (const one of all) {
      const refusal = addressRefusal(one);
      if (refusal !== undefined && refusal !== 'no-mailbox') continue;
      if (isMailbox(one) !== isMailbox(addressSpec(one))) disagree.push(one);
    }
  }
  expect(disagree).toEqual([]);
});
