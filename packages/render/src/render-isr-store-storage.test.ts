// The shared ISR store over a disk (plan 101 slice 14 P3): two replicas read one page, a bust on
// either fences a render that began before it — including one whose check passed just before the
// bump landed (write, then verify) — and the disk stays bounded across both.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { CacheTag } from '@ultimat3/cache';
import { isolateGraph, resetGraph, tag } from '@ultimat3/cache';
import { clearRoutes, describePages } from './registry';
import { isrController } from './render-isr';
import { memoryDisk } from './render-isr-disk-fixture';
import { isrKeyIn, isrRouteWith } from './render-isr-fixture';
import type { IsrEntry, IsrStore } from './render-isr-store';
import { storageIsrStore } from './render-isr-store-storage';

const entry = (path: string, html = `<p>${path}</p>`): IsrEntry => ({
  path,
  html,
  hash: 'h',
  generatedAt: 0,
  ttlMs: null,
  stale: false,
});

describe('storageIsrStore', () => {
  test('two stores over one disk share an entry, under any path a key can spell', async () => {
    const { disk } = memoryDisk();
    const a = storageIsrStore({ disk });
    const b = storageIsrStore({ disk });
    const path = '/precios-espa%C3%B1a?page=2&__x_locale=es';
    await a.set(entry(path));
    expect((await b.get(path))?.html).toBe(`<p>${path}</p>`);
    expect(await b.paths()).toEqual([path]);
    expect(await b.markStale(path)).toBe(true);
    expect((await a.get(path))?.stale).toBe(true);
    await b.delete(path);
    expect(await a.get(path)).toBeUndefined();
    expect(await a.markStale(path)).toBe(false);
  });

  test("a stored object that is not this key's entry is a miss, never a cast", async () => {
    const { disk, objects } = memoryDisk();
    const store = storageIsrStore({ disk });
    await store.set(entry('/a'));
    const [key] = [...objects.keys()];
    objects.set(key ?? '', { bytes: new TextEncoder().encode('{"path":"/b"}'), at: 99 });
    expect(await store.get('/a')).toBeUndefined();
  });

  // A page's address is a visitor's to choose. Asked of the two disks this repo runs (2026-12-24): a
  // local one refuses a name past 242 characters, and an S3 gateway over a file system writes one of
  // 228 to 255 ONCE and refuses to overwrite it, so a page could be stored and never marked stale.
  const LONGEST_NAME = 201;
  /** `length` bytes are `length * 4 / 3` characters of base64url: 150 are the longest whole name. */
  const LONG = [150, 151, 400, 700].map((length) => `/${'s'.repeat(length - 1)}`);

  test('a long address is held under names a disk keeps, each page under its own', async () => {
    const { disk, objects } = memoryDisk();
    const store = storageIsrStore({ disk });
    for (const path of LONG) await store.set(entry(path));
    const names = [...objects.keys()].flatMap((key) => key.split('/'));
    expect(Math.max(...names.map((name) => name.length))).toBeLessThanOrEqual(LONGEST_NAME);
    expect(await store.paths()).toEqual(LONG);
    for (const path of LONG) expect((await store.get(path))?.html).toBe(`<p>${path}</p>`);
    const [first, ...rest] = LONG;
    await store.delete(first ?? '');
    expect(await store.paths()).toEqual(rest);
  });

  // 33.2 lists `isr/page/` and decodes every name in it: one it cannot read ended each of its busts,
  // so after a rollback nothing was revalidated any more.
  test('what 33.2 lists it can read, long addresses or not', async () => {
    const { disk, objects } = memoryDisk();
    const store = storageIsrStore({ disk });
    for (const path of ['/a', ...LONG]) await store.set(entry(path));
    const listed = [...objects.keys()].filter((key) => key.startsWith('isr/page/'));
    const read = listed.map((key) =>
      new TextDecoder().decode(
        Uint8Array.fromBase64(key.slice('isr/page/'.length), { alphabet: 'base64url' }),
      ),
    );
    expect(read.sort()).toEqual(['/a', LONG[0] ?? '']);
  });

  test('a long address 33.2 wrote as one name is listed, and deleted under that name too', async () => {
    const { disk, objects } = memoryDisk();
    const store = storageIsrStore({ disk });
    const path = LONG[1] ?? '';
    const name = new TextEncoder()
      .encode(path)
      .toBase64({ alphabet: 'base64url', omitPadding: true });
    await disk.put(`isr/page/${name}`, new TextEncoder().encode(JSON.stringify(entry(path))));
    await store.set(entry(path));
    expect(await store.paths()).toEqual([path]);
    await store.delete(path);
    expect([...objects.keys()]).toEqual([]);
  });

  // Its bust lists `page/` alone and leaves these: rolled forward again, the same build answered the
  // page of before the write as a fresh hit, and one on a tag alone for ever.
  test('a bust by 33.2 moves the fence, and a long address written under it is none any more', async () => {
    const { disk } = memoryDisk();
    const store = storageIsrStore({ disk });
    const [path, marked] = [LONG[1] ?? '', LONG[2] ?? ''];
    const sampled = (await store.tagFence?.sample(['post'])) ?? '';
    for (const each of [path, marked]) {
      await store.tagFence?.setIfCurrent(entry(each), ['post'], sampled);
    }
    expect(await store.get(path)).toEqual(entry(path));
    // Marked stale by a bust of this release: the copy is still answered, once, as every stale one.
    await store.markStale(marked);
    await storageIsrStore({ disk }).tagFence?.bump(['post']);
    expect(await store.get(path)).toBeUndefined();
    expect(await store.get(marked)).toEqual({ ...entry(marked), stale: true });
    await storageIsrStore({ disk }).tagFence?.bump(['member']);
    const now = (await store.tagFence?.sample(['post'])) ?? '';
    await store.tagFence?.setIfCurrent(entry(path), ['post'], now);
    expect(await store.get(path)).toEqual(entry(path));
  });

  test('a name nobody can read is passed over, and the pages beside it are still listed', async () => {
    const { disk } = memoryDisk();
    const store = storageIsrStore({ disk });
    await store.set(entry('/a'));
    await disk.put('isr/page/not~base64', new Uint8Array(1));
    expect(await store.paths()).toEqual(['/a']);
  });

  test('the bounds count long addresses as they count every page', async () => {
    const { disk } = memoryDisk();
    const store = storageIsrStore({ disk, maxEntries: 2, sweepEvery: 1 });
    const [, one, two] = LONG;
    for (const path of [one ?? '', '/a', two ?? '', '/b']) await store.set(entry(path));
    expect(await store.paths()).toEqual(['/b', two ?? '']);
  });

  test('an address past what a disk names at all is not held, and is no error', async () => {
    const { disk, objects } = memoryDisk();
    const store = storageIsrStore({ disk });
    const path = `/${'s'.repeat(2_000)}`;
    await store.set(entry(path));
    expect(objects.size).toBe(0);
    expect(await store.get(path)).toBeUndefined();
    expect(await store.markStale(path)).toBe(false);
    await store.delete(path);
  });

  test('the generation fence refuses a write whose reading another replica moved', async () => {
    const { disk } = memoryDisk();
    const writer = storageIsrStore({ disk });
    const purger = storageIsrStore({ disk });
    const sampled = await writer.tagFence?.sample(['post']);
    await purger.tagFence?.bump(['post']);
    expect(await writer.tagFence?.setIfCurrent(entry('/a'), ['post'], sampled ?? '')).toBe(false);
    expect(await purger.get('/a')).toBeUndefined();
  });

  test('a bump that lands between the check and the write takes the page down again', async () => {
    const { disk, hooks } = memoryDisk();
    const writer = storageIsrStore({ disk });
    const purger = storageIsrStore({ disk });
    const sampled = (await writer.tagFence?.sample(['post'])) ?? '';
    hooks.beforePut = async (key) => {
      if (!key.includes('/page/')) return;
      hooks.beforePut = undefined;
      await purger.tagFence?.bump(['post']);
    };
    expect(await writer.tagFence?.setIfCurrent(entry('/a'), ['post'], sampled)).toBe(false);
    expect(await purger.get('/a')).toBeUndefined();
  });

  // Every bust marks the copies of a build that is gone too: written each time, they were the newest, and
  // the pages of the build that serves went first.
  test('a page that is stale already is not written again, so the sweep takes it first', async () => {
    const { disk } = memoryDisk();
    const store = storageIsrStore({ disk, maxEntries: 2, sweepEvery: 1 });
    await store.set(entry('/gone'));
    expect(await store.markStale('/gone')).toBe(true);
    await store.set(entry('/a'));
    expect(await store.markStale('/gone')).toBe(true);
    await store.set(entry('/b'));
    expect(await store.paths()).toEqual(['/a', '/b']);
  });

  test('a bump never writes a value an earlier reading held, so a late one cannot revive it', async () => {
    const { disk } = memoryDisk();
    let n = 0;
    const token = (): string => {
      n += 1;
      return `t${n}`;
    };
    const store = storageIsrStore({ disk, token });
    const first = await store.tagFence?.sample(['post']);
    await store.tagFence?.bump(['post']);
    const second = await store.tagFence?.sample(['post']);
    await store.tagFence?.bump(['post']);
    expect(new Set([first, second, await store.tagFence?.sample(['post'])]).size).toBe(3);
  });

  test('bounded in entries across replicas: the oldest write goes first', async () => {
    const { disk } = memoryDisk();
    const a = storageIsrStore({ disk, maxEntries: 2, sweepEvery: 1 });
    const b = storageIsrStore({ disk, maxEntries: 2, sweepEvery: 1 });
    await a.set(entry('/1'));
    await b.set(entry('/2'));
    await a.set(entry('/3'));
    expect(await b.paths()).toEqual(['/2', '/3']);
  });

  test('bounded in bytes, and a page over the whole cap is not kept', async () => {
    const { disk } = memoryDisk();
    const store = storageIsrStore({ disk, maxBytes: 400, sweepEvery: 1 });
    await store.set(entry('/a', 'a'.repeat(150)));
    await store.set(entry('/b', 'b'.repeat(150)));
    expect(await store.paths()).toEqual(['/b']);
    await store.set(entry('/huge', 'x'.repeat(401)));
    expect(await store.paths()).toEqual(['/b']);
  });

  test('admits by the bytes it writes, the same bytes the sweep counts', async () => {
    // Admitted on `html.length` and swept on the object's size, a page under the cap by the one
    // measure and over it by the other was written and then swept out — with the page before it.
    const { disk } = memoryDisk();
    const store = storageIsrStore({ disk, maxBytes: 400, sweepEvery: 1 });
    await store.set(entry('/a', 'a'));
    await store.set(entry('/b', 'b'.repeat(390)));
    expect(await store.paths()).toEqual(['/a']);
  });

  test('refuses a bound that is not a whole number', () => {
    const { disk } = memoryDisk();
    expect(() => storageIsrStore({ disk, maxEntries: Number.NaN })).toThrow(/maxEntries/);
    expect(() => storageIsrStore({ disk, sweepEvery: 0 })).toThrow(/sweepEvery/);
  });
});

describe('storageIsrStore under two controllers', () => {
  const postTag: CacheTag = tag('post');
  const POST = 'apps/web/site/blog/[slug]/page.tsx';
  const restoreGraph = isolateGraph();
  beforeEach(() => {
    clearRoutes();
    resetGraph();
  });
  afterAll(() => {
    clearRoutes();
    restoreGraph();
  });

  test('one replica renders, the other hits; a purge on the other takes it down for both', async () => {
    isrRouteWith(POST, { tags: [postTag], ttl: '10m', onInvalidate: 'purge' });
    const { disk } = memoryDisk();
    const none = (): readonly string[] => [];
    const one = isrController({
      store: storageIsrStore({ disk }),
      routes: describePages,
      isrDependents: none,
    });
    const two = isrController({
      store: storageIsrStore({ disk }),
      routes: describePages,
      isrDependents: none,
    });
    const key = isrKeyIn('/blog/a');
    await one.serve(key, () => '<p>published</p>');
    expect((await two.serve(key, () => '<p>never called</p>')).state).toBe('hit');
    expect(await two.revalidateByTags([postTag])).toEqual([key]);
    expect((await one.serve(key, () => '<p>gone</p>')).state).toBe('miss');
  });

  // Bug hunt, plan 101 slice 14: the process fence was asked BEFORE the store write and never
  // after. Over a disk the write is a round trip, and a `markStale` landing inside it found no page
  // to mark — then the put landed fresh, and a tag-only page answered as a fresh hit for good.
  test('a markStale that lands while the page is being written is not lost', async () => {
    isrRouteWith(POST, { tags: [postTag] });
    const { disk, hooks } = memoryDisk();
    const ctl = isrController({ store: storageIsrStore({ disk }), routes: describePages });
    const key = isrKeyIn('/blog/a');
    hooks.beforePut = async (written) => {
      if (!written.includes('/page/')) return;
      hooks.beforePut = undefined;
      await ctl.markStale(key);
    };
    await ctl.serve(key, () => '<p>before the write</p>');
    const next = await ctl.serve(key, () => '<p>after the write</p>');
    expect(next.state).not.toBe('hit');
  });

  test('a purge that lands while the page is being written takes it down, even with no store fence', async () => {
    isrRouteWith(POST, { tags: [postTag], ttl: '10m', onInvalidate: 'purge' });
    const { disk, hooks } = memoryDisk();
    // Without the store's own fence only the process fence, asked again after the write, sees it.
    const full = storageIsrStore({ disk });
    const store: IsrStore = {
      get: full.get,
      set: full.set,
      markStale: full.markStale,
      delete: full.delete,
      paths: full.paths,
    };
    const ctl = isrController({ store, routes: describePages });
    const key = isrKeyIn('/blog/a');
    hooks.beforePut = async (written) => {
      if (!written.includes('/page/')) return;
      hooks.beforePut = undefined;
      await ctl.revalidateByTags([postTag]);
    };
    await ctl.serve(key, () => '<p>withdrawn</p>');
    expect(await store.get(key)).toBeUndefined();
  });
});
