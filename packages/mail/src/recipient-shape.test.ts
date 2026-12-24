// A recipient no mail server takes is refused at `send()`, on every driver: kept by the memory one,
// `to: ''` was a green test and a dead-lettered job.

import { describe, expect, test } from 'bun:test';
import { addressRefusal } from './envelope-address';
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

describe('send() and the queue ask it first, whatever the driver', () => {
  test.each(['', 'ada', ' ada@x.test', 'a@x.test, b@x.test'])('%p is refused', (address) => {
    expect(addressRefusal(address)).toBe('no-mailbox');
  });

  test('an injection keeps its own reason', () => {
    expect(addressRefusal('ada\r\nRCPT TO:<x@x.test>')).toBe('injection');
    expect(addressRefusal('Ada <ada@x.test>')).toBeUndefined();
  });
});
