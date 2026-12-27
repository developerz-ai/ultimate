// A renamed column on the embedded database `x dev` runs, rows in it: `column-rename-fixture.ts`.

import { describe, test } from 'bun:test';
import { proveRename, RENAMES } from './column-rename-fixture';
import { pgliteClient } from './pglite';

const PGLITE_BOOT_MS = 30_000;

describe('unit · embedded · a renamed column keeps its values', () => {
  for (const [what, given] of Object.entries(RENAMES)) {
    test(
      what,
      async () => {
        const client = pgliteClient();
        try {
          await proveRename(client, given);
        } finally {
          await client.close();
        }
      },
      PGLITE_BOOT_MS,
    );
  }
});
