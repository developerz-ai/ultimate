// The atomic counter patch on the memory driver — the cases `patch-increment-fixture.ts` holds,
// which `patch-increment.live.test.ts` runs unchanged against a real server.

import { afterAll, describe } from 'bun:test';
import { database, memoryDriver } from './database';
import { type CountedDb, counted, incrementCases, lockedCounted } from './patch-increment-fixture';
import { clearRegistry } from './registry';

afterAll(() => {
  clearRegistry();
});

describe('unit · memory · increment()', () => {
  const db: CountedDb = database(
    { hooks: counted, locked: lockedCounted },
    { driver: memoryDriver() },
  );
  incrementCases(() => db, 0);
});
