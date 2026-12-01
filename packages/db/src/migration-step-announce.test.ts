// A migration outside a transaction commits statement by statement: each one is announced before
// the next starts, so a serving process re-reads row security's catalog before a long index build
// rather than after it.

import { describe, expect, test } from 'bun:test';
import { recordingClient } from './fake';
import { applyMigrationStep } from './migration-step';
import type { SqlFragment } from './sql';

describe('unit · a migration outside a transaction announces each statement', () => {
  test('the announcement follows each statement, before the next one runs', async () => {
    const client = recordingClient();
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
      (text, at) => at > enable && text.startsWith('NOTIFY x_schema_changed'),
    );
    // Inside the ALTER's own transaction: the news commits with the change, never after it.
    const commit = texts.findIndex((text, at) => at > enable && text === 'COMMIT');
    expect([enable >= 0, notify > enable, notify < commit, commit < build]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(texts.slice(build).some((text) => text.startsWith('NOTIFY x_schema_changed'))).toBe(
      true,
    );
  });

  test('a statement that committed alone is recorded even when its announcement cannot be sent', async () => {
    const inner = recordingClient();
    // A full notification queue refuses the `NOTIFY` after the index build, the one that follows a
    // statement Postgres already committed: running it again would build the index again.
    const client = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'execute') return Reflect.get(target, property, receiver);
        return (fragment: SqlFragment) => {
          const built = target.texts.at(-1)?.includes('create index concurrently') === true;
          if (built && fragment.text.startsWith('NOTIFY')) {
            return Promise.reject(new Error('too many notifications in the NOTIFY queue'));
          }
          return target.execute(fragment);
        };
      },
    });
    let recorded = false;
    const up =
      '-- transaction: false\ncreate index concurrently if not exists notes_at on notes (at);';
    await applyMigrationStep(client, {
      id: '20990101000000_full_queue',
      up,
      script: up,
      lockTimeoutMs: 1_000,
      record: async () => {
        recorded = true;
      },
    });
    expect(recorded).toBe(true);
  });
});
