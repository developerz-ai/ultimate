import { describe } from 'bun:test';
import { memoryInboxStore } from './inbox';
import { memoryDeliveryLedger } from './ledger';
import { ownedByOrg } from './tenant-key-fixture';

describe('unit · two orgs under one key', () => {
  const stores = { ledger: memoryDeliveryLedger(), inbox: memoryInboxStore() };
  ownedByOrg('memory', () => stores);
});
