// The announcement is `NOTIFY`, a command no function privilege gates (`pg_notify` is), its payload
// a constant spelled as a literal: `NOTIFY` binds no parameter.

import { describe, expect, test } from 'bun:test';
import { recordingClient } from './fake';
import { announceSchemaChange } from './schema-changed';

describe('announceSchemaChange', () => {
  test('notifies the one channel, asking no privilege first', async () => {
    const client = recordingClient();
    await announceSchemaChange(client);
    expect(client.texts).toEqual(['NOTIFY x_schema_changed']);
  });

  test('a failure carries its payload', async () => {
    const client = recordingClient();
    await announceSchemaChange(client, 'failed');
    expect(client.texts).toEqual(["NOTIFY x_schema_changed, 'failed'"]);
  });
});
