// The snapshot frame of one entry: whether it says which entity its rows are is decided here alone.

import { describe, expect, test } from 'bun:test';
import { makeCursor } from './cursor';
import type { JsonValue, LiveRow } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { snapshotFrame } from './live-send';
import { NO_CHANGE } from './matcher-bridge';
import { type QueryEntry, queryEntry } from './query-window';

const input: JsonValue = { orgId: 'o1' };
const seated: readonly LiveRow[] = [
  { id: 'p1', orgId: 'o1', likes: 0 },
  { id: 'p2', orgId: 'o1', likes: 0 },
];

function feed(named: Pick<LiveQueryDefinition, 'rowEntity'>): QueryEntry {
  const definition: LiveQueryDefinition = {
    name: 'liveFeed',
    entities: ['posts'],
    snapshot: async () => ({ rows: seated, lsn: '' }),
    visible: () => true,
    matcher: () => ({ entities: ['posts'], match: () => NO_CHANGE }),
    ...named,
  };
  return queryEntry('liveFeed:1', definition, input, definition.matcher(input));
}

describe('snapshotFrame is the one place the identity scope is decided', () => {
  test('an entry that names no entity ships no `entity` key at all', () => {
    const entry = feed({});
    const frame = snapshotFrame(entry, 's1', seated, makeCursor(entry.qid, '', seated, 0));

    expect(frame).not.toHaveProperty('entity');
    expect(frame).toMatchObject({ type: 'snapshot', sid: 's1', rows: seated });
  });

  test('an entry that names one ships it, so the client can share rows under it', () => {
    const entry = feed({ rowEntity: () => 'posts' });

    expect(snapshotFrame(entry, 's1', seated, makeCursor(entry.qid, '', seated, 0))).toMatchObject({
      entity: 'posts',
    });
  });
});
