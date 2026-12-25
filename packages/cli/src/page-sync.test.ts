// `pageSync` is the one composition both boots take their document head from. What is pinned here
// is the half that reads the ENTITY registry: the persisted record types, read per call, so an
// entity registered after boot still reaches the next document.

import { afterAll, expect, test } from 'bun:test';
import { clearRegistry, entity, uuid } from '@ultimat3/entity';
import { pageSync } from './page-sync';

const ON = { enabled: true } as const;

afterAll(() => {
  clearRegistry();
});

test('persisted names every entity declared persist: true, and only those, read at call time', async () => {
  // OUTSIDE the checkout, so no realtime resolves and no worker is built — this is not about it.
  const sync = await pageSync(Bun.env['TMPDIR'] ?? '/tmp', {}, 'build-under-test', ON);
  entity('page_sync_kept', { persist: true, columns: { id: uuid().primaryKey() } });
  entity('page_sync_dropped', { columns: { id: uuid().primaryKey() } });

  expect(sync.persisted()).toContain('page_sync_kept');
  expect(sync.persisted()).not.toContain('page_sync_dropped');
});

test('the scripts it serves are the scripts it hands the service worker to precache', async () => {
  // The checkout's own realtime resolves from here, so both scripts are built.
  const sync = await pageSync(`${import.meta.dir}/../../realtime`, {}, 'build-under-test', ON);
  const urls = sync.scripts.map((script) => script.url);
  expect(urls.some((url) => url.startsWith('/_x/assets/page-boot/'))).toBe(true);
  expect(urls.some((url) => url.startsWith('/_x/assets/sync-worker/'))).toBe(true);
  expect(sync.head?.bootUrl).toBe(
    urls.find((url) => url.startsWith('/_x/assets/page-boot/')) ?? '',
  );
});

test('two page boots are served, and only the one the documents name is precached', async () => {
  const sync = await pageSync(`${import.meta.dir}/../../realtime`, {}, 'build-under-test', ON);
  const { bootUrl, readerBootUrl } = sync.head ?? {};
  const served = sync.scripts.map((script) => script.url);
  expect(served).toContain(bootUrl ?? 'no boot');
  expect(served).toContain(readerBootUrl ?? 'no reader boot');
  expect(readerBootUrl).not.toBe(bootUrl);
  const boots = (queues: boolean): readonly string[] =>
    sync
      .precached(queues)
      .map((script) => script.url)
      .filter((url) => url.startsWith('/_x/assets/page-boot/'));
  expect(boots(true)).toEqual([bootUrl ?? '']);
  expect(boots(false)).toEqual([readerBootUrl ?? '']);
});

// Reported by an app with `realtime: { enabled: false }`: no sync node is started (`role-realtime.ts`),
// yet every page still carried `<meta name="ultimate-sync" content="/_x/sync">` and the worker and
// boot scripts — a target nothing serves, for a page runtime to dial.
test('realtime off: no sync target, no worker, no boot script, nothing to precache', async () => {
  const sync = await pageSync(`${import.meta.dir}/../../realtime`, {}, 'build-under-test', {
    enabled: false,
  });
  expect(sync.head).toBeUndefined();
  expect(sync.routes).toEqual([]);
  expect(sync.scripts).toEqual([]);
});

// `realtime.maxQueued` reaches the page boot only through the document: the boot builds the
// outbox, and the boot is a classic script with no config of its own.
test("realtime.maxQueued rides the head as the outbox's ceiling; unset rides nothing", async () => {
  const root = Bun.env['TMPDIR'] ?? '/tmp';
  const capped = await pageSync(root, {}, 'build-under-test', { enabled: true, maxQueued: 50 });
  expect(capped.head?.outboxMaxQueued).toBe(50);
  const open = await pageSync(root, {}, 'build-under-test', ON);
  expect(open.head !== undefined && 'outboxMaxQueued' in open.head).toBe(false);
});
