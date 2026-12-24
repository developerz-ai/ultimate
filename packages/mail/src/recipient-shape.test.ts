// An address no mail server takes, wherever 34.0.0 refuses one: sent, as it always was, and said.
// `send()` screens an address for what could inject, never for being one, so `to: ''` was a green
// test and a dead-lettered job, and a `replyTo` with no domain was delivered without a word.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installLogSink, stringField } from '@ultimat3/core';
import { loadCatalog, registerCatalog } from '@ultimat3/i18n';
import type { JobRunArgs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installMailDriver, resetMailDriver } from './adapter';
import { blocks } from './blocks';
import { logMailDriver, type MailMessage, memoryMailDriver } from './driver';
import { smtpMailDriver } from './driver-smtp';
import { addressRefusal, assertEnvelopeAddress } from './envelope-address';
import { sendMailJob } from './job';
import { defineMail, registeredMails, restoreMails, type SendOptions, send } from './mail';
import { addressSpec } from './mime';
import { isMailbox, resetRecipientWarnings } from './recipient-shape';
import { ADDRESSES } from './recipient-shape-fixture';

const registered = registeredMails();
registerCatalog('en', loadCatalog({ shape: { subject: 'Hi', body: 'Hi' } }));
const shapeMail = defineMail({
  id: 'recipient-shape',
  subject: 'shape.subject',
  input: t.object({}),
  template: () => [blocks.paragraph('shape.body')],
});
afterAll(() => {
  restoreMails(registered);
  resetRecipientWarnings();
});

const environment = Bun.env['ULTIMATE_ENV'];
beforeEach(() => installMailDriver(logMailDriver()));
afterEach(() => {
  resetMailDriver();
  if (environment === undefined) delete Bun.env['ULTIMATE_ENV'];
  else Bun.env['ULTIMATE_ENV'] = environment;
});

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
const runRow = (row: MailMessage): Promise<unknown> => {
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

/** The warnings `run` logged, and what it did with the address: refused it, warned or took it. */
async function hear(run: () => unknown) {
  resetRecipientWarnings();
  const lines: Record<string, unknown>[] = [];
  const release = installLogSink((line) => lines.push(JSON.parse(line)));
  let code: string | undefined;
  try {
    await run();
  } catch (error) {
    code = stringField(error, 'code') ?? String(error);
  } finally {
    release();
  }
  const warnings = lines.filter((line) => line['msg'] === 'fake.mail.recipient');
  const warned = warnings.length > 0;
  // Refused AND warned is no verdict of the table's: the app has its error already.
  const verdict = code === undefined ? (warned ? 'warned' : 'taken') : warned ? `${code}+` : code;
  return { verdict, warnings };
}

const REFUSALS: ReadonlySet<string> = new Set([
  'X_MAIL_ADDRESS_INVALID',
  'X_MAIL_HEADER_INVALID',
  'X_VALIDATION_FAILED',
  'X_CONFIG_INVALID',
]);

/** Every place 34.0.0 refuses an address. */
const PLACES: readonly (readonly [string, (address: string) => unknown])[] = [
  ['send() to', (address) => sendWith({ to: address })],
  ['send() cc', (address) => sendWith({ cc: [address] })],
  ['send() bcc', (address) => sendWith({ bcc: ['b@x.test', address] })],
  ['send() replyTo', (address) => sendWith({ replyTo: address })],
  ['a queued row, to', (address) => runRow(message({ to: [address] }))],
  ['a queued row, replyTo', (address) => runRow(message({ replyTo: address }))],
  ['the smtp driver, to', (address) => smtp('a@x.test').send(message({ to: [address] }))],
  ['the smtp driver, from', (address) => smtp(address).send(message({}))],
];

/** Refused by 33.x already: an empty address in a queue row (`t.string`), a blank SMTP sender. */
const refusedBlank = (place: string, address: string): boolean =>
  place.startsWith('a queued row')
    ? address === ''
    : place === 'the smtp driver, from' && address.trim() === '';

// Production included: a `replyTo` a customer typed is there, and in no test.
describe.each(['test', 'production'])('in %s, warned of exactly what 34.0.0 refuses', (where) => {
  test.each(PLACES)('%s', async (place, run) => {
    Bun.env['ULTIMATE_ENV'] = where;
    const heard: (readonly [string, string])[] = [];
    for (const [address] of ADDRESSES) {
      const { verdict } = await hear(() => run(address));
      heard.push([address, REFUSALS.has(verdict) ? 'refused' : verdict]);
    }
    expect(heard).toEqual(
      ADDRESSES.map(([address, verdict]) => [
        address,
        refusedBlank(place, address) ? 'refused' : verdict,
      ]),
    );
  });

  test('assertEnvelopeAddress, of a bare address', async () => {
    Bun.env['ULTIMATE_ENV'] = where;
    for (const [address, verdict] of ADDRESSES) {
      const heard = (await hear(() => assertEnvelopeAddress('recipient', address))).verdict;
      const expected = /[<>]/.test(address) || verdict === 'refused';
      expect([address, heard]).toEqual([address, expected ? 'X_MAIL_ADDRESS_INVALID' : verdict]);
    }
  });
});

// 34.0.0 asks `isMailbox` of the bare address `addressSpec` finds, 33.x of the address as written.
test('isMailbox says the same of an address as written and of the mailbox inside it', () => {
  const units = ['a', '@', '<', '>', '"', ' ', ','];
  const disagree: string[] = [];
  let all = [''];
  for (let length = 1; length <= 6; length += 1) {
    all = all.flatMap((start) => units.map((unit) => start + unit));
    for (const one of all) {
      if (addressRefusal(one) !== undefined) continue;
      if (isMailbox(one) !== isMailbox(addressSpec(one))) disagree.push(one);
    }
  }
  expect(disagree).toEqual([]);
});

describe('the line', () => {
  test('names the mail and the field, never the address, and says each once', async () => {
    const row = message({ to: ['ada.private'], replyTo: 'support.private' });
    const { warnings } = await hear(async () => {
      await runRow(row);
      await runRow(row);
    });
    const about = (field: string) =>
      expect.stringContaining(`mail "welcome" has a ${field} that is not one local@domain address`);
    expect(warnings.map((line) => line['level'])).toEqual(['warn', 'warn']);
    expect(warnings.map((line) => line['cause'])).toEqual([about('to'), about('replyTo')]);
    for (const { cause } of warnings) expect(cause).toContain('34.0.0 refuses it at send()');
    expect(warnings[0]?.['fix']).toContain("to: ['a@x.test', 'b@x.test']");
    expect(warnings[1]?.['fix']).toContain("replyTo: 'Support <support@x.test>'");
    expect(JSON.stringify(warnings)).not.toContain('.private');
  });

  test('names MAIL_FROM, never its value, when the driver is built', async () => {
    const { warnings } = await hear(() => [smtp('App <app.private>'), smtp('other.private')]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.['cause']).toContain('34.0.0 refuses every send');
    expect(warnings[0]?.['fix']).toStartWith('MAIL_FROM="App <no-reply@yourdomain.test>"');
    expect(JSON.stringify(warnings)).not.toContain('.private');
  });

  // The stand-in for a transport: what smtp refuses on 34.0.0 of a message no `send()` made.
  test('is said by the memory driver of the addresses a transport is handed', async () => {
    const { warnings } = await hear(() => memoryMailDriver().send(message({ cc: ['ada'] })));
    expect(warnings.map((line) => line['cause'])).toEqual([expect.stringContaining('has a cc')]);
    expect(warnings[0]?.['fix']).toContain("{ to, cc: ['a@x.test', 'b@x.test'], locale }");
    const replyTo = await hear(() => memoryMailDriver().send(message({ replyTo: 'ada' })));
    expect(replyTo.verdict).toBe('taken');
  });
});
