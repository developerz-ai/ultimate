// The announcement asks its privilege in a statement of its own, and sends nothing without it: a
// `case` around the call would still fail, since Postgres checks the privilege when it plans.

import { describe, expect, test } from 'bun:test';
import { recordingClient } from './fake';
import { announceSchemaChange } from './schema-changed';

describe('announceSchemaChange', () => {
  test('a role without EXECUTE on pg_notify sends no notification, and nothing fails', async () => {
    const client = recordingClient().on(/has_function_privilege/, { rows: [{ allowed: false }] });
    await announceSchemaChange(client);
    expect(client.texts.some((text) => text.includes('select pg_catalog.pg_notify('))).toBe(false);
  });

  test('a role that may notifies on the one channel', async () => {
    const client = recordingClient().on(/has_function_privilege/, { rows: [{ allowed: true }] });
    await announceSchemaChange(client, 'failed');
    expect(client.statements.at(-1)?.values).toEqual(['x_schema_changed', 'failed']);
  });
});
