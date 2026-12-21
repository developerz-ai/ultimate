// The announcement is `NOTIFY`, a command no function privilege gates (`pg_notify` is), its payload
// a constant spelled as a literal: `NOTIFY` binds no parameter. On the real embedded database
// (issue #1781): what is pinned is what a LISTENing session receives, not the text sent.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import { pgliteClient } from './pglite';
import { announceSchemaChange, SCHEMA_CHANGED_CHANNEL } from './schema-changed';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient();

afterAll(async () => {
  await client.close();
});

afterEach(() => resetInstrumentation());

/** Every payload delivered on the channel while `send` runs, and every statement `send` sent. */
async function heard(send: () => Promise<void>): Promise<{ payloads: string[]; texts: string[] }> {
  const payloads: string[] = [];
  const subscription = await client.listen(SCHEMA_CHANGED_CHANNEL, (payload) => {
    payloads.push(payload);
  });
  const seen: DbStatementEvent[] = [];
  const off = subscribe('db.statement', (event) => void seen.push(event.payload));
  try {
    await send();
  } finally {
    off();
    await subscription.unlisten();
  }
  return { payloads, texts: seen.map((event) => event.text) };
}

describe('announceSchemaChange', () => {
  test(
    'a listener hears the one channel, and nothing was asked first',
    async () => {
      const { payloads, texts } = await heard(() => announceSchemaChange(client));
      expect(payloads).toEqual(['']);
      expect(texts).toEqual(['NOTIFY x_schema_changed']);
    },
    PGLITE_BOOT_MS,
  );

  test('a failure carries its payload to the listener', async () => {
    const { payloads } = await heard(() => announceSchemaChange(client, 'failed'));
    expect(payloads).toEqual(['failed']);
  });
});
