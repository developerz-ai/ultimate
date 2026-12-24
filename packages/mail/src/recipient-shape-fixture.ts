// Single responsibility: the one table of addresses the mailbox rule is proved on, read by every
// place that asks it. A row says what a major does with the address, so `next` reads the same table.

/**
 * `taken`: sent by 33.x and by the next major. `warned`: sent by 33.x with a warning, refused next.
 * `refused`: `X_MAIL_ADDRESS_INVALID` or `X_MAIL_HEADER_INVALID` on both, so there is nothing to warn of.
 */
export type AddressVerdict = 'taken' | 'warned' | 'refused';

export const ADDRESSES: readonly (readonly [address: string, verdict: AddressVerdict])[] = [
  ['ada@x.test', 'taken'],
  ['Ada <ada@x.test>', 'taken'],
  ['Doe, Ada <ada@x.test>', 'taken'],
  ['Żaneta <z@x.test>', 'taken'],
  ['ada+tag@mail.x.test', 'taken'],
  ['root@localhost', 'taken'],
  ['"ada lovelace"@x.test', 'taken'],
  ['"a@b"@x.test', 'taken'],
  // The last `<…>` is the mailbox, whatever the display name before it holds.
  ['Ada <3 <ada@x.test>', 'taken'],
  ['a > b <ada@x.test>', 'taken'],
  ['Ada <ada@x.test> <bob@x.test>', 'taken'],
  ['Ada <ada@x.test>  ', 'taken'],
  ['', 'warned'],
  [' ', 'warned'],
  ['ada', 'warned'],
  ['Ada <ada>', 'warned'],
  ['Ada <ada@x.test> <bob>', 'warned'],
  ['ada@', 'warned'],
  ['@x.test', 'warned'],
  [' ada@x.test', 'warned'],
  ['a da@x.test', 'warned'],
  ['a@b@x.test', 'warned'],
  ['a@x.test, b@x.test', 'warned'],
  ['a@x.test;b@x.test', 'warned'],
  ['josé@exämple.test', 'refused'],
  ['Ada <adä@x.test>', 'refused'],
  ['a<b@x.test', 'refused'],
  ['ada@x.test>', 'refused'],
  ['ada>', 'refused'],
  ['ops@x.test\u0007', 'refused'],
  ['ops@x.test\r\nRCPT TO:<evil@y.test>', 'refused'],
];
