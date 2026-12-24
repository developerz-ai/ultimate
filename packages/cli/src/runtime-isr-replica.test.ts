// Single responsibility: which server an `isr` page kept until its tag is busted is rendered from.
// A standby milliseconds behind the bust would put the old row back, and a tag-only page has no ttl
// to end it: the withdrawn article is a fresh hit until the next write.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { invalidateTags, isolateGraph, tag } from '@ultimat3/cache';
import {
  db,
  type ReplicatedClient,
  recordingClient,
  replicatedClient,
  setDbClient,
  sql,
} from '@ultimat3/db';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { clearRoutes, defineRoute, h, registerRoute } from '@ultimat3/render';
import { isrController } from '@ultimat3/render/server';
import { attachedIsr } from './runtime-isr';
import { appRoutes } from './runtime-render';
import { positionStage } from './runtime-replica-position';

const BUILD_ID = 'isr-replica-under-test';
const POST = tag('post');
const restoreGraph = isolateGraph();
let client: ReplicatedClient;
let primaryTitle = 'old';

beforeEach(() => {
  primaryTitle = 'old';
  const primary = recordingClient();
  client = replicatedClient(
    { ...primary, query: async <T>() => [{ title: primaryTitle }] as unknown as readonly T[] },
    // Held at the row from before the write.
    recordingClient().on('select title', { rows: [{ title: 'old' }] }),
  );
  setDbClient(client);
});

afterEach(() => {
  setDbClient(undefined);
  clearRoutes();
});

afterAll(() => {
  isrController().attach()();
  restoreGraph();
});

function page(revalidate: { readonly tags: readonly [typeof POST] } | { readonly ttl: string }) {
  registerRoute({
    file: 'apps/web/site/news/page.tsx',
    component: (props: { readonly data?: { readonly title?: string } }) =>
      h('h1', {}, props.data?.title ?? ''),
    config: defineRoute({
      render: 'isr',
      revalidate,
      load: async () =>
        (await db().query<{ title: string }>(sql`select title from posts`))[0] ?? { title: '' },
      offline: 'network-only',
      hydrate: 'never',
      budget: { js: '0kb' },
      meta: () => ({ title: 'News', description: 'an isr page' }),
    }),
  });
  const attached = attachedIsr({ buildId: BUILD_ID });
  const server = httpServer({
    routes: appRoutes({ buildId: BUILD_ID, isr: attached.isr }),
    middleware: [positionStage()],
    role: 'web',
    config: defineHttpConfig({ dev: true, buildId: BUILD_ID, rateLimit: { scope: 'process' } }),
  });
  const visit = async (): Promise<{ readonly html: string; readonly position: string | null }> => {
    const response = await server.fetch(new Request('http://dev.test/news'));
    return {
      html: /<h1[^>]*>(.*?)<\/h1>/.exec(await response.text())?.[1] ?? 'no h1',
      position: response.headers.get('x-ultimate-position'),
    };
  };
  return { attached, visit };
}

describe('unit · an isr page and a standby that is behind', () => {
  test('the render after a bust stores the new row, for one primary read, and writes nothing', async () => {
    const { attached, visit } = page({ tags: [POST] });
    try {
      expect((await visit()).html).toBe('old');
      primaryTitle = 'new';
      await invalidateTags([POST]);
      // The stale copy is answered once, and re-rendered behind that answer.
      await visit();
      while (attached.isr.inflight() > 0) await Promise.resolve();
      const after = await visit();
      expect(after.html).toBe('new');
      // A fill is not a write: no position is stamped on a visitor who only read.
      expect(after.position).toBeNull();
      expect(client.stats).toMatchObject({ replica: 0, primary: 2 });
    } finally {
      attached.release();
    }
  });

  test('a page with a ttl and no tag is still rendered from the replica', async () => {
    const { attached, visit } = page({ ttl: '1m' });
    try {
      expect((await visit()).html).toBe('old');
      expect(client.stats).toMatchObject({ replica: 1, primary: 0 });
    } finally {
      attached.release();
    }
  });
});
