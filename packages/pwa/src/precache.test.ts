import { describe, expect, expectTypeOf, test } from 'bun:test';
import type { PrecacheInput } from './precache';
import { buildPrecacheManifest, serializePrecacheManifest } from './precache';
import type { PwaRoute } from './strategies';

const routes: readonly PwaRoute[] = [
  {
    path: '/',
    surface: 'site',
    mode: 'static',
    offline: 'precache',
    revision: 'r1',
    bytes: 2_048,
  },
  {
    path: '/pricing',
    surface: 'site',
    mode: 'static',
    offline: 'precache',
    revision: 'r2',
    bytes: 4_096,
  },
  { path: '/blog/:slug', surface: 'site', mode: 'isr', offline: 'precache', dynamic: true },
  { path: '/dashboard', surface: 'app', mode: 'stream', offline: 'runtime' },
  { path: '/legal', surface: 'site', mode: 'static', offline: 'network-only' },
];

describe('buildPrecacheManifest', () => {
  test('contains exactly the precache routes and the fallback', () => {
    const manifest = buildPrecacheManifest({
      buildId: 'b1',
      routes,
      offlineFallbackUrl: '/offline',
    });

    expect(manifest.entries.map((e) => e.url)).toEqual(['/', '/offline', '/pricing']);
    // runtime and network-only routes are never precached
    expect(manifest.entries.some((e) => e.url === '/dashboard')).toBe(false);
    expect(manifest.entries.some((e) => e.url === '/legal')).toBe(false);
  });

  test('the shell trio and `dataUrl` are gone: a hand-built one adds no entry', () => {
    const withData = buildPrecacheManifest({
      buildId: 'b1',
      // @ts-expect-error `PwaRoute.dataUrl` left in 32.0.0
      routes: [{ ...routes[0], dataUrl: '/_x/data/home.json' }],
    });
    expect(withData.entries.map((e) => e.url)).toEqual(['/']);

    const withShell = buildPrecacheManifest({
      buildId: 'b1',
      routes: [],
      // @ts-expect-error `shellUrl` left in 32.0.0
      shellUrl: '/_x/shell.html',
    });
    expect(withShell.entries).toEqual([]);
    expectTypeOf<
      Extract<'shellUrl' | 'shellRevision' | 'shellBytes', keyof PrecacheInput>
    >().toEqualTypeOf<never>();
  });

  /**
   * The offline document is precached like everything else, so it obeys the same rule the file
   * header states: the revision is a CONTENT HASH, never the build id, or every deploy re-fetches
   * it. It had no way to be one — `ServiceWorkerConfig` carried no field to pass a hash through —
   * so the one document an offline navigation depends on was the single entry re-downloaded on
   * every deploy, and its bytes were hardcoded to 0, under-counting `warnBytes` by exactly the
   * size of the page that has to survive a lost network.
   */
  test('the offline document takes a content hash and its own byte count when given one', () => {
    const hashed = buildPrecacheManifest({
      buildId: 'b1',
      routes: [],
      offlineFallbackUrl: '/offline',
      offlineFallbackRevision: 'deadbeef',
      offlineFallbackBytes: 3_072,
    });
    const entry = hashed.entries.find((e) => e.url === '/offline');
    expect(entry).toEqual({
      url: '/offline',
      revision: 'deadbeef',
      bytes: 3_072,
      reason: 'fallback',
    });
    expect(hashed.totalBytes).toBe(3_072);
  });

  test('and falls back to the build id and 0 bytes when not, which is the old behaviour', () => {
    const plain = buildPrecacheManifest({
      buildId: 'b1',
      routes: [],
      offlineFallbackUrl: '/offline',
    });
    expect(plain.entries.find((e) => e.url === '/offline')).toEqual({
      url: '/offline',
      revision: 'b1',
      bytes: 0,
      reason: 'fallback',
    });
  });

  /**
   * Entry order is CODE UNITS, never `localeCompare`: this manifest is emitted into `sw.js`, whose
   * header promises byte-identical output for identical input, and `localeCompare` with no locale
   * argument answers from the runtime's ICU default and collation version — so an asset named
   * `/App.js` sorts one way here and the other way on a machine with a different ICU, and the SW
   * update check fires on a no-op deploy. `@ultimat3/jobs`' `job.ts:359` states the same rule.
   */
  test('entries sort by code unit, so two ICU builds emit one manifest', () => {
    const manifest = buildPrecacheManifest({
      buildId: 'b1',
      routes: [],
      assets: [
        { url: '/app.js', revision: 'a', bytes: 1 },
        { url: '/App.js', revision: 'b', bytes: 1 },
        { url: '/_boot.js', revision: 'c', bytes: 1 },
      ],
    });

    expect(manifest.entries.map((e) => e.url)).toEqual(['/App.js', '/_boot.js', '/app.js']);
  });

  test('a personal page is never precached, even when it declares precache', () => {
    const manifest = buildPrecacheManifest({
      buildId: 'b1',
      routes: [
        { path: '/', surface: 'site', mode: 'static', offline: 'precache' },
        { path: '/panel', surface: 'app', mode: 'ssr', offline: 'precache', personal: true },
      ],
    });
    expect(manifest.entries.map((entry) => entry.url)).toEqual(['/']);
  });

  test('a dynamic route cannot be precached as one URL and says so', () => {
    const manifest = buildPrecacheManifest({ buildId: 'b1', routes });
    expect(manifest.entries.some((e) => e.url === '/blog/:slug')).toBe(false);
    expect(manifest.warnings.some((w) => w.includes('/blog/:slug'))).toBe(true);
  });

  test('warns past the size threshold', () => {
    const heavy = buildPrecacheManifest({
      buildId: 'b1',
      routes,
      assets: [{ url: '/app.js', revision: 'a1', bytes: 6 * 1024 * 1024 }],
    });
    expect(heavy.warnings[0]).toContain('precache is 6mb');
    expect(heavy.totalBytes).toBe(6 * 1024 * 1024 + 2_048 + 4_096);
  });

  /**
   * The warning is read by a human deciding what to move to `offline: 'runtime'`, and this package
   * had its own `formatBytes` that stopped at `mb` — so a precache that grew past a gigabyte
   * reported a four-digit `mb`. One formatter, in `@ultimat3/core`, shared with the route budget
   * message that reports the same bytes on the other side of the build.
   */
  test('past a gigabyte the warning reads in gb, not in four-digit mb', () => {
    const enormous = buildPrecacheManifest({
      buildId: 'b1',
      routes: [],
      assets: [{ url: '/everything.js', revision: 'a1', bytes: 3 * 1024 * 1024 * 1024 }],
    });
    expect(enormous.warnings[0]).toContain('precache is 3gb');
    // The threshold beside it is still `5mb` — only the total crossed into gb.
    expect(enormous.warnings[0]).not.toContain('3072mb');
  });

  // `PrecacheAsset` carried a `critical?: boolean` whose comment read "critical assets (the shell
  // CSS, the LCP font) are precached even if large" — a promise kept by nothing, because there is
  // no size filter anywhere in this file and never was. Every declared asset is precached whatever
  // it weighs; `warnBytes` warns on the TOTAL and excludes nothing. The field was deleted rather
  // than implemented: a filter added now would silently drop assets an app precaches today, and a
  // precache manifest quietly missing an entry is an app that 404s offline. This is the assertion
  // that would have caught the lie, and the one that fails if a filter is ever added in silence.
  test('nothing is excluded for being large — a size filter does not exist', () => {
    const huge = buildPrecacheManifest({
      buildId: 'b1',
      routes: [],
      assets: [
        { url: '/tiny.css', revision: 'a1', bytes: 10 },
        { url: '/huge.js', revision: 'a2', bytes: 500 * 1024 * 1024 },
      ],
      warnBytes: 1,
    });
    expect(huge.entries.map((entry) => entry.url)).toEqual(['/huge.js', '/tiny.css']);
    // Warned about, and still precached: the warning is the whole of the size behaviour.
    expect(huge.warnings).toHaveLength(1);
  });

  test('the revision is the content hash, so unchanged assets survive a deploy', () => {
    const first = buildPrecacheManifest({ buildId: 'b1', routes });
    const second = buildPrecacheManifest({ buildId: 'b2', routes });
    const revisionOf = (url: string, entries: readonly { url: string; revision: string }[]) =>
      entries.find((e) => e.url === url)?.revision;

    expect(revisionOf('/pricing', first.entries)).toBe('r2');
    expect(revisionOf('/pricing', second.entries)).toBe('r2');
    expect(serializePrecacheManifest(first)).toBe(serializePrecacheManifest(second));
  });
});

/**
 * `totalBytes > warnBytes` is the only thing that says an install will stall on a slow
 * connection, and it is false when either side is `NaN` — one asset whose byte count did not
 * arrive as a number takes the whole budget warning down with it, silently, in a function whose
 * output is otherwise byte-identical per commit.
 */
describe('the precache budget refuses a byte count that is not one', () => {
  test('a NaN warnBytes is refused rather than disabling the warning', () => {
    expect(() => buildPrecacheManifest({ buildId: 'b1', routes, warnBytes: Number.NaN })).toThrow(
      /warnBytes/,
    );
  });

  test("a single asset's NaN bytes is refused rather than making the total NaN", () => {
    expect(() =>
      buildPrecacheManifest({
        buildId: 'b1',
        routes,
        assets: [{ url: '/app.js', revision: 'a1', bytes: Number.NaN }],
        warnBytes: 1,
      }),
    ).toThrow(/bytes/);
  });

  test('a route whose bytes are not a number is refused with the same rule', () => {
    expect(() =>
      buildPrecacheManifest({
        buildId: 'b1',
        routes: [
          {
            path: '/',
            surface: 'site',
            mode: 'static',
            offline: 'precache',
            revision: 'r1',
            bytes: Number.POSITIVE_INFINITY,
          },
        ],
        warnBytes: 1,
      }),
    ).toThrow(/bytes/);
  });
});
