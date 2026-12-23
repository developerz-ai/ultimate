// A row its own entity refuses: `infinity` in a timestamp, a state the code no longer names, a
// currency nobody mints. Postgres holds it and sends it, and thrown out of the decoder it ended the
// stream, on every run, for every tenant. It is a change with its values left out instead.

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import {
  begin,
  commit,
  insert,
  POST_COLUMNS,
  POSTS_OID,
  relation,
  remove,
  start,
  update,
  xlog,
} from './pg-replication-fixture';
import { forgetUnread } from './pg-replication-row';

const BAD = 'do-not-log-me';
const good = (id: string) => [id, 'fine', 'org-2', '100', 'EUR', null];
const bad = (id: string) => [id, 'fine', 'org-1', '100', BAD, null];

let error: ReturnType<typeof spyOn<typeof logger, 'error'>>;
beforeEach(() => {
  forgetUnread();
  error = spyOn(logger, 'error').mockImplementation(() => undefined);
});
afterEach(() => error.mockRestore());

test('its key and its tenant go on, the stream too, and the log names the table once', async () => {
  const { server, events, settled, feed } = await start();
  server.push(xlog(relation(POSTS_OID, 'posts', POST_COLUMNS)));
  server.push(xlog(begin(0x1000n, 0n, 42)));
  server.push(xlog(insert(POSTS_OID, bad('p1'))));
  server.push(xlog(insert(POSTS_OID, good('p2'))));
  server.push(xlog(update(POSTS_OID, bad('p1'), good('p1'))));
  server.push(xlog(remove(POSTS_OID, bad('p3'))));
  server.push(xlog(insert(POSTS_OID, good('p4'))));
  server.push(xlog(commit(0x1000n, 0x1010n, 0n)));
  await settled(5);

  const seen = events.map(({ op, before, after, orgId, oversized }) => [
    op,
    (after ?? before)?.id,
    orgId,
    oversized,
  ]);
  expect(seen).toEqual([
    ['insert', 'p1', 'org-1', true],
    ['insert', 'p2', 'org-2', undefined],
    // One image is enough: what it held before decides which lists it leaves.
    ['update', 'p1', 'org-2', true],
    ['delete', 'p3', 'org-1', true],
    ['insert', 'p4', 'org-2', undefined],
  ]);
  expect(events[0]?.after).toEqual({ id: 'p1', orgId: 'org-1' } as never);
  // Named, so a channel keyed by one of them re-reads the table rather than missing the change.
  expect(events[0]?.omitted).toEqual(['price', 'title']);
  expect(feed.stats()).toMatchObject({ failure: null, delivered: 5 });

  const said = error.mock.calls.filter(([event]) => event === 'realtime.change_unread');
  expect(said).toHaveLength(1);
  expect(said[0]?.[1]).toMatchObject({ table: 'posts' });
  expect(String(said[0]?.[1]?.['cause'])).toContain('a value in price_minor its entity refuses');
  expect(JSON.stringify(said)).not.toContain(BAD);
  await feed.stop();
});
