// The reader before it knows anything, and what an unknown URL may cost. Production, 2026-12: six
// chunks asked for at once on a fresh pod answered one 200 and five 404s for files the disk held,
// and every URL nobody published took 1.0 to 1.6 s to say so.

import { describe, expect, jest, test } from 'bun:test';
import type { FrozenClock } from '@ultimat3/core';
import { ctxOf, frozenClock, installLogSink } from '@ultimat3/core';
import { defineHttpConfig, requestContext, UltimateRequest } from '@ultimat3/http';
import type { ListOptions, StorageDriver } from '@ultimat3/storage';
import { memoryStorageDriver, StorageError } from '@ultimat3/storage';
import type { BuildAsset } from './retained-assets';
import { publishBuildAssets } from './retained-assets';
import { retainedPrefix } from './retained-assets-layout';
import type { RetainedAssetsOptions } from './retained-assets-read';
import { RETAINED_MISS_WAIT_MS, retainedAssets } from './retained-assets-read';

const PREFIX = retainedPrefix('app', 'production');
const config = defineHttpConfig({ dev: true, rateLimit: { scope: 'process' } });

const js = (url: string): BuildAsset => ({
  url,
  contentType: 'text/javascript',
  body: new TextEncoder().encode(url),
});

const publish = (
  disk: StorageDriver,
  clock: FrozenClock,
  buildId: string,
  urls: readonly string[],
) =>
  publishBuildAssets({
    disk,
    prefix: PREFIX,
    diskName: 'assets',
    buildId,
    builds: 10,
    assets: urls.map(js),
    clock,
  });

const requestFor = (path: string): UltimateRequest => {
  const url = new URL(`http://app.test${path}`);
  const ctx = requestContext({ url, method: 'GET', role: 'web', config, logger: ctxOf({}).logger });
  return new UltimateRequest(new Request(url), ctx);
};

interface Probe {
  readonly disk: StorageDriver;
  readonly lists: string[];
  readonly gets: string[];
  /** The most `get` calls open at one time. */
  readonly peak: () => number;
}

/** `memory`, its listings and reads counted; each listing waits for `listing()`, or takes its throw. */
const probe = (
  memory: StorageDriver,
  listing: () => Promise<void> = () => Promise.resolve(),
): Probe => {
  const lists: string[] = [];
  const gets: string[] = [];
  let open = 0;
  let peak = 0;
  return {
    lists,
    gets,
    peak: () => peak,
    disk: {
      ...memory,
      list: async (options?: ListOptions) => {
        lists.push(options?.prefix ?? '');
        await listing();
        return memory.list(options);
      },
      get: async (key: string) => {
        gets.push(key);
        open += 1;
        peak = Math.max(peak, open);
        // One turn of the queue: calls made side by side are all open before the first goes on.
        await Promise.resolve();
        open -= 1;
        return memory.get(key);
      },
    },
  };
};

const unavailable = (): Promise<never> =>
  Promise.reject(
    new StorageError({
      code: 'X_STORAGE_LIST_FAILED',
      cause: 'the bucket is away',
      fix: 'x doctor --json',
    }),
  );

const reading = (
  disk: StorageDriver,
  clock: FrozenClock,
  options: Partial<RetainedAssetsOptions> = {},
) => retainedAssets({ disk, prefix: PREFIX, clock, ...options });

const CHUNKS = [1, 2, 3, 4, 5, 6].map((n) => `/islands/c-${String(n).repeat(8)}.js`);

describe('a reader that has read nothing yet', () => {
  test('six retained chunks asked for at once are six answers, over one listing', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'earlier', CHUNKS);
    const gate = Promise.withResolvers<void>();
    const { disk, lists } = probe(memory, () => gate.promise);
    const reader = reading(disk, clock);

    // All six asked while the first listing is still out, then the disk answers it.
    const asked = CHUNKS.map((url) => reader.read(requestFor(url)));
    gate.resolve();
    const answers = await Promise.all(asked);

    expect(answers.map((answer) => answer?.status)).toEqual(CHUNKS.map(() => 200));
    expect(lists).toHaveLength(1);
  });

  test('primed at boot, the first request for a retained chunk lists nothing', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'earlier', CHUNKS);
    const { disk, lists } = probe(memory);
    const reader = reading(disk, clock);

    await reader.prime();
    lists.length = 0;

    expect((await reader.read(requestFor(CHUNKS[0] ?? '')))?.status).toBe(200);
    expect(lists).toEqual([]);
  });

  test('a build published right after this pod primed is read at its first request', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'earlier', CHUNKS);
    const reader = reading(memory, clock);
    await reader.prime();
    await publish(memory, clock, 'later', ['/islands/c-later.js']);

    expect((await reader.read(requestFor('/islands/c-later.js')))?.status).toBe(200);
  });

  test('a first listing that failed is not remembered as "nothing is retained"', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'earlier', CHUNKS);
    let away = true;
    const { disk } = probe(memory, () => (away ? unavailable() : Promise.resolve()));
    const reader = reading(disk, clock);
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      await Promise.all(CHUNKS.map((url) => reader.read(requestFor(url))));
      away = false;
      clock.advance(1_000);
      expect((await reader.read(requestFor(CHUNKS[0] ?? '')))?.status).toBe(200);
    } finally {
      release();
    }
    // One listing failed, so one line says it — not one per request that waited on it.
    expect(lines.filter((line) => line.includes('the bucket is away'))).toHaveLength(1);
  });
});

describe('a disk that lists but will not read', () => {
  test('is said on failures 1, 2, 4 and once when it is back, never a line per chunk', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'earlier', CHUNKS);
    let away = true;
    const reader = reading(
      {
        ...memory,
        stat: (key) =>
          away ? Promise.reject(new TypeError('the bucket refused the read')) : memory.stat(key),
      },
      clock,
    );
    const lines: Record<string, unknown>[] = [];
    const release = installLogSink((line) =>
      lines.push(JSON.parse(line) as Record<string, unknown>),
    );
    try {
      for (const url of CHUNKS) expect(await reader.read(requestFor(url))).toBeUndefined();
      away = false;
      expect((await reader.read(requestFor(CHUNKS[0] ?? '')))?.status).toBe(200);
    } finally {
      release();
    }
    expect(lines.map((line) => [line['msg'], line['failures'] ?? line['after']])).toEqual([
      ['assets.retain_read_failed', 1],
      ['assets.retain_read_failed', 2],
      ['assets.retain_read_failed', 4],
      ['assets.retain_read_failed recovered', 6],
    ]);
  });
});

describe('what a URL no build names may cost', () => {
  test('a listing that stalls holds the request for the wait, then finishes on its own', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'earlier', CHUNKS);
    let listing: Promise<void> = Promise.resolve();
    const { disk } = probe(memory, () => listing);
    const reader = reading(disk, clock);
    await reader.prime();
    const later = '/islands/later-0a0a0a0a.js';
    await publish(memory, clock, 'later', [later]);
    clock.advance(5_000);
    const stalled = Promise.withResolvers<void>();
    listing = stalled.promise;

    jest.useFakeTimers();
    try {
      // The listing never answers here: only the wait can let this request go.
      const asked = reader.read(requestFor('/islands/x.js.map'));
      jest.advanceTimersByTime(RETAINED_MISS_WAIT_MS);
      expect(await asked).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }

    // The listing the request gave up on is still the refresh: what it found is served.
    stalled.resolve();
    await reader.prime();
    expect((await reader.read(requestFor(later)))?.status).toBe(200);
  });

  test('a refresh reads only the manifests it has not read, and those side by side', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    for (const [n, url] of CHUNKS.entries()) await publish(memory, clock, `b${String(n)}`, [url]);
    const probed = probe(memory);
    const reader = reading(probed.disk, clock);

    await reader.prime();
    expect(probed.gets).toHaveLength(CHUNKS.length);
    expect(probed.peak()).toBeGreaterThan(1);

    probed.gets.length = 0;
    clock.advance(5_000);
    await publish(memory, clock, 'newest', ['/islands/n-0b0b0b0b.js']);
    expect((await reader.read(requestFor('/islands/n-0b0b0b0b.js')))?.status).toBe(200);
    expect(probed.gets.filter((key) => key.includes('/builds/'))).toHaveLength(1);
  });

  test('a build re-dated by a rollback, or gone from the disk, is seen by the next refresh', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const memory = memoryStorageDriver({ clock });
    await publish(memory, clock, 'gone', [CHUNKS[0] ?? '']);
    const reader = reading(memory, clock);
    expect((await reader.read(requestFor(CHUNKS[0] ?? '')))?.status).toBe(200);
    for (const { key } of (await memory.list({ prefix: `${PREFIX}/` })).rows)
      await memory.delete(key);
    clock.advance(5_000);
    expect(await reader.read(requestFor('/islands/unknown.js'))).toBeUndefined();
    expect(await reader.read(requestFor(CHUNKS[0] ?? ''))).toBeUndefined();
  });

  test.each([Number.NaN, 0, 2.5])('missWaitMs %p is refused', (missWaitMs) => {
    expect(() =>
      retainedAssets({ disk: memoryStorageDriver(), prefix: PREFIX, missWaitMs }),
    ).toThrow('X_INVARIANT');
  });
});
