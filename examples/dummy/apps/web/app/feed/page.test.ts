// /feed on the server: the rows are the socket's, so what the document itself reads is the activity
// badge, the acting org's published count, streamed into its `<Hole>`.
import { useT } from '@postly/i18n';
import { recordingClient, setDbClient } from '@ultimat3/db';
import { afterEach, expect, renderRoute, unitTest } from '@ultimat3/testing';
import { demoActorFor } from '../auth/demo-actor';
import * as page from './page';

afterEach(() => setDbClient(undefined));

unitTest('the badge counts the acting org’s published posts', async () => {
  // The read is bounded (`timeoutMs`), so it runs in a transaction on the database's own client.
  const pool = recordingClient()
    .on(/pg_settings/, { rows: [{ ms: '10000' }] })
    .on(/count\(\*\)/, { rows: [{ count: 2 }] });
  setDbClient(pool);
  const actor = demoActorFor('mara');
  const { text } = await renderRoute(page, { url: 'https://example.test/feed', actor });
  expect(text).toContain(useT()('app.feed.activity', { count: 2 }));
  const counted = pool.statements.filter(({ text: sql }) => sql.includes('count(*)'));
  expect(counted.map(({ values }) => values)).toEqual([[actor.orgId, 'published']]);
});
