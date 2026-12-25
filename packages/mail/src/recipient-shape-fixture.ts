// Single responsibility: the one table of addresses the mailbox rule is proved on, read by every
// place that asks it. The rows are the 33.x ones, unedited: what that major warned of is refused here.

/**
 * `taken`: sent, by 33.x as well. `warned`: 33.x sent it with a warning, and here it is
 * `X_MAIL_ADDRESS_INVALID` with `meta.reason: 'no-mailbox'`. `refused`: for what it could inject or
 * for a mailbox out of ASCII, by both.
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
