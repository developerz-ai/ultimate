// A digest-pinned FROM the floor edit listed is dropped once a codemod moved it onto a digest the
// scaffold wrote at or above the floor; one still below it, or the app's own digest, stays owed.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp; each case writes its own scratch app.
import { mkdtemp, rm } from 'node:fs/promises';
// why: the scratch app lives under the OS temp directory, which only node:os names.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { SCAFFOLD_BUN_IMAGE } from './templates/bun-image';
import { editBunSites } from './upgrade-bun-floor';
import { settledManual } from './upgrade-bun-settled';

const OLD =
  'oven/bun:1.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a';
const OWN = `oven/bun:1.4-alpine@sha256:${'ab'.repeat(32)}`;
const dockerfile = (deps: string, runtime: string): string =>
  `FROM ${deps} AS deps\nRUN bun install\nFROM ${runtime} AS runtime\n`;

let root = '';
afterEach(async () => {
  if (root !== '') await rm(root, { recursive: true, force: true });
  root = '';
});

async function app(text: string): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'bun-settled-'));
  await Bun.write(join(root, 'docker/Dockerfile'), text);
  return root;
}

describe('settledManual', () => {
  const floor = SCAFFOLD_BUN_IMAGE.patch;
  const listed = editBunSites('docker/Dockerfile', dockerfile(OLD, OLD), floor).manual;

  test('the scaffold digest below the floor is listed before the codemod runs', () => {
    expect(listed.map((site) => site.line)).toEqual([1, 3]);
  });

  test('both sites settle once the file holds the scaffold image the floor names', async () => {
    const dir = await app(dockerfile(SCAFFOLD_BUN_IMAGE.ref, SCAFFOLD_BUN_IMAGE.ref));
    expect(await settledManual(dir, listed, floor)).toEqual([]);
  });

  test('a site still below the floor, or pinned to the app own digest, stays owed', async () => {
    const dir = await app(dockerfile(SCAFFOLD_BUN_IMAGE.ref, OWN));
    expect((await settledManual(dir, listed, floor)).map((site) => site.line)).toEqual([3]);
  });

  // A codemod that inserts a line above a stale FROM moves it: matched by its listed line alone,
  // the moved pin vanished from the report while still below the floor.
  test('a stale site a codemod moved down a line is still owed, at its new line', async () => {
    const dir = await app(`# pinned by hand\n${dockerfile(SCAFFOLD_BUN_IMAGE.ref, OLD)}`);
    const moved = listed.slice(1).map((site) => ({ ...site, line: 4 }));
    expect(await settledManual(dir, listed, floor)).toEqual(moved);
  });

  test('no floor moved, or nothing listed, answers the list as it is', async () => {
    const dir = await app(dockerfile(OLD, OLD));
    expect(await settledManual(dir, listed, undefined)).toBe(listed);
    expect(await settledManual(dir, [], floor)).toEqual([]);
  });

  // A rescan finds a raisable pin as an edit, not a listing: an outside site would vanish (#1812).
  test('a site outside the app root stays owed as listed, never re-scanned', async () => {
    const dir = await app(dockerfile(SCAFFOLD_BUN_IMAGE.ref, SCAFFOLD_BUN_IMAGE.ref));
    const outside = { path: '../.bun-version', line: 1, text: '1.3.14', why: 'outside' };
    expect(await settledManual(dir, [...listed, outside], floor)).toEqual([outside]);
  });

  test('a file the gate removed owes nothing', async () => {
    root = await mkdtemp(join(tmpdir(), 'bun-settled-'));
    expect(await settledManual(root, listed, floor)).toEqual([]);
  });
});
