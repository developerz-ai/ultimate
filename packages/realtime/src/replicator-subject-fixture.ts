// Test-only: a change for one tenant, and tenant ids no plain subject token spells. The unit suite and
// the one against a real NATS server read the same list.

import type { ChangeEvent } from './changefeed';

export const changeFor = (orgId: string | null): ChangeEvent => ({
  table: 'posts',
  op: 'insert',
  before: null,
  after: { id: 'p1' },
  lsn: '0/1',
  txid: '1',
  orgId,
  at: 0,
  write: null,
});

export const ODD = [
  'Acme Corp',
  'Acme Corp Ltd',
  'acme\r\nPUB x 0',
  '',
  'a..b',
  '.a',
  'a.',
  'żółw',
  '*',
  '>',
];
