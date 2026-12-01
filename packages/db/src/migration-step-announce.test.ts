// A migration outside a transaction commits statement by statement: each one is announced before
// the next starts, so a serving process re-reads row security's catalog before a long index build
// rather than after it.

import { describe, expect, test } from 'bun:test';
import { recordingClient } from './fake';
import { applyMigrationStep } from './migration-step';

describe('unit · a migration outside a transaction announces each statement', () => {
  test('the announcement follows each statement, before the next one runs', async () => {
    const client = recordingClient().on(/has_function_privilege/, { rows: [{ allowed: true }] });
    const up =
      '-- transaction: false\nalter table notes enable row level security;\ncreate index concurrently if not exists notes_at on notes (at);';
    await applyMigrationStep(client, {
      id: '20990101000000_probe',
      up,
      script: up,
      lockTimeoutMs: 1_000,
      record: async () => undefined,
    });
    const texts = client.texts.map((text) => text.replace(/\s+/g, ' ').trim());
    const enable = texts.findIndex((text) => text.includes('enable row level security'));
    const build = texts.findIndex((text) => text.includes('create index concurrently'));
    const notify = texts.findIndex(
      (text, at) => at > enable && text.startsWith('select pg_catalog.pg_notify('),
    );
    // Inside the ALTER's own transaction: the news commits with the change, never after it.
    const commit = texts.findIndex((text, at) => at > enable && text === 'COMMIT');
    expect([enable >= 0, notify > enable, notify < commit, commit < build]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(texts.slice(build).some((text) => text.startsWith('select pg_catalog.pg_notify('))).toBe(
      true,
    );
  });
});
