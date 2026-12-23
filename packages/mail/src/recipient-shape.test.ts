// A recipient no mail server takes, on the driver that takes anything: kept, as it always was, and
// said. `send()` screens an address for what could inject, never for being one, so `to: ''` was a
// green test and a dead-lettered job.

import { describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { type MailMessage, memoryMailDriver } from './driver';
import { isMailbox } from './recipient-shape';

describe('isMailbox', () => {
  test.each([
    'ada@x.test',
    'Ada <ada@x.test>',
    'Doe, Ada <ada@x.test>',
    'Żaneta <z@x.test>',
    'ada+tag@mail.x.test',
    'root@localhost',
    '"ada lovelace"@x.test',
    '"a@b"@x.test',
  ])('%s is one', (address) => {
    expect(isMailbox(address)).toBe(true);
  });

  // Each of these is a 501 or a 553 from a real server (`testing`'s `mail-recipient-shape.live.test.ts`).
  test.each(['', 'ada', 'ada@', '@x.test', ' ada@x.test', 'a da@x.test', 'a@b@x.test'])(
    '%p is none',
    (address) => {
      expect(isMailbox(address)).toBe(false);
    },
  );

  test('two addresses in one string are none', () => {
    expect(isMailbox('a@x.test, b@x.test')).toBe(false);
    expect(isMailbox('a@x.test;b@x.test')).toBe(false);
  });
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

const said = async (...messages: readonly MailMessage[]) => {
  const lines: Record<string, unknown>[] = [];
  const release = installLogSink((line) => lines.push(JSON.parse(line)));
  const driver = memoryMailDriver();
  try {
    for (const each of messages) await driver.send(each);
  } finally {
    release();
  }
  expect(driver.sent).toHaveLength(messages.length);
  return lines.filter((line) => line['msg'] === 'fake.mail.recipient');
};

describe('the memory driver', () => {
  test('names the mail, never the address, and says it once per mail', async () => {
    const lines = await said(
      message({ to: ['ada.private'] }),
      message({ to: ['ada.private'] }),
      message({ mailId: 'invite', cc: [''] }),
      message({ mailId: 'digest', bcc: ['a@x.test, b@x.test'] }),
    );
    expect(lines.map((line) => /mail "(\w+)"/.exec(String(line['cause']))?.[1])).toEqual([
      'welcome',
      'invite',
      'digest',
    ]);
    expect(JSON.stringify(lines)).not.toContain('ada.private');
    expect(lines[0]).toMatchObject({ level: 'warn' });
  });

  test('is silent on every address a server takes', async () => {
    expect(await said(message({ to: ['Ada <ada@x.test>'], cc: ['b@x.test'] }))).toEqual([]);
  });
});
