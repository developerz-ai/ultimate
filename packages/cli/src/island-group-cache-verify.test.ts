// What a cache entry must prove before it is served, and how entries are written and swept —
// against entries on disk, without a build: the key, the stamps, the integrity of what a hit
// serves, a write raced by an edit or an install, one that fails half-way, entries nobody reads.

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
// why: `node:` by necessity — Bun ships no recursive delete, directory listing, mkdir, rename,
// symlink or utimes.
import { lutimes, mkdir, readdir, rename, rm, symlink, utimes } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import type { IslandChunk } from './island-bundle';
import { inputDigester, listingDigester, packageDigester } from './island-cache-inputs';
import type { GroupOutput } from './island-group-cache';
import {
  groupKey,
  ISLAND_CACHE_DIR,
  readGroup,
  sweepGroupCache,
  writeGroup,
} from './island-group-cache';
import { clearIslandChunkCache } from './island-identity';
import { processRoot } from './process-root-fixture';
import { islandCompiler } from './solid-loader';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'group-cache-verify'));
const CACHE = join(ROOT, ISLAND_CACHE_DIR);
const ISLAND = join(ROOT, 'apps/web/site/one.island.tsx');
const SHEET = join(ROOT, 'apps/web/site/one.module.scss');
const DAY = 86_400_000;

const chunk = (code: string): IslandChunk => ({
  file: 'apps/web/site/one.island.tsx',
  moduleId: 'one',
  url: '/islands/one-abcd1234.js',
  code,
  bytes: code.length,
  imports: [],
});

const output = (over: Partial<GroupOutput> = {}): GroupOutput => ({
  chunks: [chunk('export const a=1;')],
  shared: [],
  inputs: [ISLAND, SHEET],
  packages: [],
  stylesheets: [SHEET],
  ...over,
});

const key = groupKey({
  group: ['one'],
  splitting: false,
  environment: 'e',
  compiler: 'c',
  persists: undefined,
});
const entryFile = (name = key): string => join(CACHE, `${name}.json`);
/** Well after every fixture file's mtime: the build "started" after they were written. */
const later = (): number => performance.timeOrigin + performance.now() + 10_000;

beforeEach(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(ISLAND, 'export const a = 1;\n');
  await Bun.write(SHEET, '.one { color: teal; }\n');
  // Old mtimes: no file is "edited while the build ran" unless a test says so.
  const old = new Date(Date.UTC(2026, 0, 1));
  await utimes(ISLAND, old, old);
  await utimes(SHEET, old, old);
  // And its directory: a listing that changed during the build refuses the write too.
  await utimes(join(ROOT, 'apps/web/site'), old, old);
});

afterEach(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

/** Rewrites the stored entry through `edit`, as an attacker or a corrupted disk would. */
async function tamper(edit: (entry: Record<string, unknown>) => void): Promise<void> {
  const entry = (await Bun.file(entryFile()).json()) as Record<string, unknown>;
  edit(entry);
  await Bun.write(entryFile(), JSON.stringify(entry));
}

describe('readGroup refuses an entry that cannot prove what it serves', () => {
  test('a valid entry is a hit — the baseline every refusal below departs from', async () => {
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    expect((await readGroup(ROOT, key, inputDigester()))?.chunks[0]?.code).toBe(
      'export const a=1;',
    );
  });

  test('no recorded inputs: nothing would ever be rehashed', async () => {
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    await tamper((entry) => {
      // And no stylesheet, which would otherwise be refused as unrecorded: the empty list alone.
      entry['inputs'] = [];
      entry['stylesheets'] = [];
    });
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });

  test('chunk code that does not hash to its recorded digest', async () => {
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    await tamper((entry) => {
      const [first] = entry['chunks'] as { code: string }[];
      if (first !== undefined) first.code = 'alert(1)';
    });
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });

  test.each([
    ['no url', (one: Record<string, unknown>) => delete one['url']],
    ['no file', (one: Record<string, unknown>) => delete one['file']],
    ['imports not a list of strings', (one: Record<string, unknown>) => (one['imports'] = [1])],
    ['bytes not a count', (one: Record<string, unknown>) => (one['bytes'] = '12')],
    ['an unknown realtime kind', (one: Record<string, unknown>) => (one['realtime'] = 'maybe')],
    ['routes not a list', (one: Record<string, unknown>) => (one['routes'] = 5)],
  ])('a chunk with valid code but %s', async (_, edit) => {
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    await tamper((entry) => {
      const [first] = entry['chunks'] as Record<string, unknown>[];
      if (first !== undefined) edit(first);
    });
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });

  test('a shared chunk with valid code but no importers', async () => {
    const shared = { url: '/islands/chunk-ab12cd34.js', code: 'x', bytes: 1, importers: [] };
    await writeGroup(ROOT, key, output({ shared: [shared] }), later(), inputDigester());
    await tamper((entry) => {
      const [first] = entry['shared'] as Record<string, unknown>[];
      if (first !== undefined) delete first['importers'];
    });
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });

  test('a stylesheet that is not one of the recorded inputs', async () => {
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    await tamper((entry) => {
      entry['stylesheets'] = ['/etc/hostname'];
    });
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });
});

describe('writeGroup', () => {
  test('records nothing when an input changed while the build ran, even by a coarse clock', async () => {
    // A 1–2 s mtime resolution, or a clock stepped back: the edit's mtime reads BEFORE the start.
    const edited = new Date(later() - 10_000 - 1_000);
    await utimes(ISLAND, edited, edited);
    await writeGroup(ROOT, key, output(), later() - 10_000, inputDigester());
    expect(await Bun.file(entryFile()).exists()).toBe(false);
  });

  test('stamps the digest read BEFORE the build, so an edit that kept its mtime still misses', async () => {
    const digestOf = inputDigester();
    await digestOf(ISLAND); // what the pre-build read of the previous entry saw
    await Bun.write(ISLAND, 'export const a = 2;\n');
    const old = new Date(Date.UTC(2026, 0, 1));
    await utimes(ISLAND, old, old);
    await writeGroup(ROOT, key, output(), later(), digestOf);
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });

  test('records nothing when a file was added beside an input while the build ran', async () => {
    // `util.ts` landing beside `util/` mid-build: every input's bytes are unchanged, the listing is
    // not — and the bundle was resolved against the listing before it.
    await Bun.write(join(ROOT, 'apps/web/site/util.ts'), 'export const word = 1;\n');
    await writeGroup(ROOT, key, output(), later() - 10_000, inputDigester());
    expect(await Bun.file(entryFile()).exists()).toBe(false);
  });

  test('stamps the listing read BEFORE the build when the pre-build read took one', async () => {
    const listingOf = listingDigester();
    await listingOf(join(ROOT, 'apps/web/site')); // the pre-build `readGroup` saw this listing
    await Bun.write(join(ROOT, 'apps/web/site/util.ts'), 'export const word = 1;\n');
    const old = new Date(Date.UTC(2026, 0, 1));
    await utimes(join(ROOT, 'apps/web/site'), old, old);
    await writeGroup(ROOT, key, output(), later(), inputDigester(), listingOf);
    expect(await readGroup(ROOT, key, inputDigester())).toBeUndefined();
  });

  test('a rename that fails leaves no partial file behind', async () => {
    // A non-empty directory where the entry goes: the rename over it fails, as EPERM does on Windows.
    await mkdir(join(entryFile(), 'occupied'), { recursive: true });
    await expect(writeGroup(ROOT, key, output(), later(), inputDigester())).rejects.toThrow();
    expect((await readdir(CACHE)).filter((name) => name !== `${key}.json`)).toEqual([]);
  });
});

// A linked install: `node_modules/chart` is a link, and only what it points at is written.
describe('a package an install touched while the build ran', () => {
  const LINK = join(ROOT, 'node_modules/chart');
  const STORED = join(ROOT, 'node_modules/.bun/chart@1.0.0/node_modules/chart');
  const MANIFEST = join(STORED, 'package.json');
  const chart = { from: join(ROOT, 'apps/web/site'), name: 'chart' };
  const manifest = (version: string): string => JSON.stringify({ name: 'chart', version });
  const old = new Date(Date.UTC(2026, 0, 1));

  beforeEach(async () => {
    await Bun.write(MANIFEST, manifest('1.0.0'));
    await symlink(STORED, LINK, 'dir');
    await utimes(MANIFEST, old, old);
    await utimes(STORED, old, old);
    await lutimes(LINK, old, old);
  });
  const written = async (): Promise<boolean> => {
    const now = later() - 10_000;
    await writeGroup(ROOT, key, output({ packages: [chart] }), now, inputDigester());
    return Bun.file(entryFile()).exists();
  };

  test('one nothing touched is kept — the baseline the refusals below depart from', async () => {
    expect(await written()).toBe(true);
  });

  // The bundle holds the old bytes: an entry stamped with the manifest found after them would be
  // served by every later build.
  test('its manifest written over: nothing is recorded', async () => {
    await Bun.write(MANIFEST, manifest('2.0.0'));
    expect(await written()).toBe(false);
  });

  test('its manifest replaced by one as old as the package cache holds: nothing is recorded', async () => {
    const cached = join(ROOT, 'cached.json');
    await Bun.write(cached, manifest('2.0.0'));
    await utimes(cached, old, old);
    await rename(cached, MANIFEST);
    expect(await written()).toBe(false);
  });

  test('its link gone between two reads of it: moved, never a failed build', async () => {
    // A pipe holds the reader between finding the package and asking when it moved: the shell's
    // open answers only once the read of the manifest has begun.
    await rm(MANIFEST);
    const script = 'mkfifo "$1" && echo ready && exec 3>"$1" && rm "$2" && echo "{}" >&3';
    const shell = Bun.spawn(['sh', '-c', script, 'sh', MANIFEST, LINK], {
      stdout: 'pipe',
      timeout: 4_000,
    });
    await shell.stdout.getReader().read();
    const { movedAt } = await packageDigester()(chart);
    expect([await shell.exited, movedAt]).toEqual([0, Number.POSITIVE_INFINITY]);
  });
});

describe('sweepGroupCache', () => {
  test('drops entries and partials nobody touched for 14 days; a hit keeps its entry alive', async () => {
    const now = Date.now();
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    const stale = groupKey({
      group: ['old'],
      splitting: false,
      environment: 'e',
      compiler: 'c',
      persists: undefined,
    });
    await Bun.write(entryFile(stale), '{}');
    await Bun.write(join(CACHE, `${stale}.json.123.abc`), '{');
    const old = new Date(now - 15 * DAY);
    await utimes(entryFile(stale), old, old);
    await utimes(join(CACHE, `${stale}.json.123.abc`), old, old);
    await utimes(entryFile(), old, old);
    // Read today: the hit refreshes the entry's mtime.
    expect(await readGroup(ROOT, key, inputDigester())).toBeDefined();

    await sweepGroupCache(ROOT, now);
    expect((await readdir(CACHE)).sort()).toEqual([`${key}.json`]);
  });

  test('an entry read under a test’s frozen clock is still alive at the next process’s sweep', async () => {
    await writeGroup(ROOT, key, output(), later(), inputDigester());
    setSystemTime(new Date(Date.UTC(2026, 0, 1)));
    try {
      expect(await readGroup(ROOT, key, inputDigester())).toBeDefined();
    } finally {
      setSystemTime();
    }
    await sweepGroupCache(ROOT, performance.timeOrigin + performance.now());
    expect(await readdir(CACHE)).toEqual([`${key}.json`]);
  });
});

describe('groupKey', () => {
  test('moves with every input a file digest cannot see', () => {
    const base = {
      group: ['one'],
      splitting: false,
      environment: 'e',
      compiler: '@solidjs/babel-plugin@2.0.4 @babel/core@8.1.4',
      persists: undefined,
    } as const;
    const same = groupKey(base);
    expect(groupKey({ ...base })).toBe(same);
    expect(groupKey({ ...base, group: ['one', 'two'] })).not.toBe(same);
    expect(groupKey({ ...base, splitting: true })).not.toBe(same);
    expect(groupKey({ ...base, environment: 'other' })).not.toBe(same);
    expect(groupKey({ ...base, persists: true })).not.toBe(same);
    // The compiler swap that served stale islands: same framework version, another compiler.
    expect(
      groupKey({ ...base, compiler: '@solidjs/babel-plugin@2.0.5 @babel/core@8.1.4' }),
    ).not.toBe(same);
    // Solid's development build is other bytes; the production build keeps its key.
    expect(groupKey({ ...base, development: true })).not.toBe(same);
    expect(groupKey({ ...base, development: false })).toBe(same);
    // A chunk folded under one size is other bytes than under another; off, the key it always had.
    expect(groupKey({ ...base, minChunkSize: 0 })).toBe(same);
    const folded = [3000, 16_384].map((minChunkSize) => groupKey({ ...base, minChunkSize }));
    expect(new Set([same, ...folded]).size).toBe(3);
  });

  test('islandCompiler names the installed compiler and Babel, by version', async () => {
    expect(await islandCompiler()).toMatch(
      /^@solidjs\/babel-plugin@\d+\.\d+\.\d+\S* @babel\/core@\d+/,
    );
  });
});
