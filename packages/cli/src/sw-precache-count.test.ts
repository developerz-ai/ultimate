// How many files a static export's worker fetches ahead: read off the framework's own `sw.js`, and
// not known, without ending a build that is done, for one an app wrote itself.

import { expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun has no spelling of the system's temp directory.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { precachedFiles } from './sw-precache-count';

const counted = async (worker?: string): Promise<number | undefined> => {
  const out = await mkdtemp(join(tmpdir(), 'x-sw-count-'));
  try {
    if (worker !== undefined) await Bun.write(join(out, 'sw.js'), worker);
    return await precachedFiles(out);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
};

test('unit · x build · the files the worker of an export fetches ahead are counted', async () => {
  expect(await counted('// sw\nconst PRECACHE_MANIFEST=["/a.js","/b.css"];\nlisten();\n')).toBe(2);
  expect(await counted()).toBeUndefined();
});

test('unit · x build · a worker of the app`s own ends no build, however it writes its list', async () => {
  for (const list of ["['/offline']", '[OFFLINE_URL]', '[...pages]'])
    expect(await counted(`const PRECACHE_MANIFEST=${list};\n`)).toBeUndefined();
  expect(await counted('self.addEventListener("fetch", () => {});\n')).toBeUndefined();
});
