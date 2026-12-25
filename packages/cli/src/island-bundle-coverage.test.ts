// A coverage build of an island: lines a map can name, the map on the chunk, Babel's lines kept —
// and none of it reaching the shipped build, which shares the group cache and never an entry.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-exists probe, no synchronous listing and no way to set an mtime.
import { existsSync, readdirSync, utimesSync } from 'node:fs';
// why: Bun ships no recursive delete.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API.
import { join } from 'node:path';
import { buildIslands } from './island-bundle';
import { groupKey, ISLAND_CACHE_DIR } from './island-group-cache';
import { processRoot } from './process-root-fixture';
import { transformIslandTsx } from './solid-loader';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'coverage'));
const ISLAND = 'apps/web/app/badge.island.tsx';
const SOURCE = [
  "import { render } from '@solidjs/web';",
  '',
  'function Badge(props: { n: number }) {',
  "  const label = 'n=' + String(props.n);",
  '  return <b class="badge">{label}</b>;',
  '}',
  '',
  'export function mount(el: HTMLElement, props: { n: number }) {',
  '  return render(() => <Badge n={props.n} />, el);',
  '}',
  '',
].join('\n');

beforeEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(join(ROOT, 'package.json'), JSON.stringify({ name: 'island-coverage' }));
  await Bun.write(join(ROOT, ISLAND), SOURCE);
});

afterEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

describe('buildIslands({ coverage: true })', () => {
  test('the chunk keeps its lines and carries the map that names the island', async () => {
    const shipped = (await buildIslands(ROOT, { only: ISLAND, reuse: false })).chunks[0];
    const covered = (await buildIslands(ROOT, { only: ISLAND, coverage: true })).chunks[0];
    if (shipped === undefined || covered === undefined) expect.unreachable('one chunk each');
    expect(shipped.map).toBeUndefined();
    const map: unknown = JSON.parse(covered.map ?? '{}');
    expect((map as { sources?: string[] }).sources?.some((one) => one.endsWith(ISLAND))).toBe(true);
    expect(covered.code.split('\n').length).toBeGreaterThan(shipped.code.split('\n').length + 5);
    // Identifiers are still mangled: only the whitespace is the coverage build's own.
    expect(covered.code).not.toContain('function Badge');
  });

  /** Older than the build, or `writeGroup` reads the fixture as edited mid-build and stores nothing. */
  const settled = (): void => {
    const past = new Date(Date.UTC(2020, 0, 1));
    for (const path of [ISLAND, 'apps/web/app', 'apps/web', 'apps', '.']) {
      utimesSync(join(ROOT, path), past, past);
    }
  };
  const entries = (): readonly string[] =>
    existsSync(join(ROOT, ISLAND_CACHE_DIR)) ? readdirSync(join(ROOT, ISLAND_CACHE_DIR)) : [];

  test('a coverage build is cached apart from the shipped one, and neither is served as the other', async () => {
    settled();
    const covered = (await buildIslands(ROOT, { only: ISLAND, coverage: true })).chunks[0];
    expect(entries()).toHaveLength(1);
    const shipped = (await buildIslands(ROOT, { only: ISLAND })).chunks[0];
    expect(entries()).toHaveLength(2);
    expect(shipped?.map).toBeUndefined();
    expect(shipped?.code).not.toBe(covered?.code);
    // The second of each is a hit: no third entry, and the bytes and the map as they were built.
    const again = (await buildIslands(ROOT, { only: ISLAND, coverage: true })).chunks[0];
    expect(again).toEqual(covered);
    expect(again?.map).toBeDefined();
    expect((await buildIslands(ROOT, { only: ISLAND })).chunks[0]).toEqual(shipped);
    expect(entries()).toHaveLength(2);
  });

  test('a hit is read from the entry, and an edited island is a miss', async () => {
    settled();
    await buildIslands(ROOT, { only: ISLAND, coverage: true });
    const path = join(ROOT, ISLAND_CACHE_DIR, entries()[0] ?? 'none');
    const entry = (await Bun.file(path).json()) as { chunks: { map: string }[] };
    await Bun.write(
      path,
      JSON.stringify({ ...entry, chunks: entry.chunks.map((one) => ({ ...one, map: 'kept' })) }),
    );
    const hit = (await buildIslands(ROOT, { only: ISLAND, coverage: true })).chunks[0];
    expect(hit?.map).toBe('kept');
    await Bun.write(join(ROOT, ISLAND), SOURCE.replace("'n='", "'m='"));
    const edited = (await buildIslands(ROOT, { only: ISLAND, coverage: true })).chunks[0];
    expect(edited?.map).not.toBe('kept');
    expect(edited?.code).toContain('m=');
  });

  test('the map names its sources from the directory the build ran in, so another one is a miss', () => {
    const parts = {
      group: [ISLAND],
      splitting: false,
      environment: 'e',
      compiler: 'c',
      persists: undefined,
    };
    const keys = [
      groupKey(parts),
      groupKey({ ...parts, coverageFrom: '/app' }),
      groupKey({ ...parts, coverageFrom: '/app/packages/web' }),
    ];
    expect(new Set(keys).size).toBe(3);
  });
});

describe('transformIslandTsx, retainLines', () => {
  test('a coverage transform keeps every source line where it was, the shipped one need not', async () => {
    const path = join(ROOT, ISLAND);
    const kept = (await transformIslandTsx(SOURCE, path, { retainLines: true })).split('\n');
    const at = (lines: readonly string[]): number =>
      lines.findIndex((line) => line.includes('const label'));
    expect(at(kept)).toBe(3);
    // Keyed by the flag too: the shipped transform after a coverage one is the shipped output.
    const shipped = await transformIslandTsx(SOURCE, path);
    expect(shipped).not.toBe(kept.join('\n'));
    expect(await transformIslandTsx(SOURCE, path, { retainLines: true })).toBe(kept.join('\n'));
  });
});
