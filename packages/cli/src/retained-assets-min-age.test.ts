// `builds` counts deploys and a tab counts hours: at three builds an app that deployed often kept
// one for 1.1 h (production, 2026-12), and dropped files an open tab still named. A build stays for
// a day after another took its place, however many came since.

import { describe, expect, test } from 'bun:test';
import type { FrozenClock } from '@ultimat3/core';
import { frozenClock } from '@ultimat3/core';
import type { StorageDriver } from '@ultimat3/storage';
import { memoryStorageDriver } from '@ultimat3/storage';
import { publishBuildAssets } from './retained-assets';
import { manifestKey, retainedFileKey, retainedPrefix } from './retained-assets-layout';

const PREFIX = retainedPrefix('app', 'production');
const HOUR = 3_600_000;
const fileOf = (build: string): string => `/islands/${build}-11111111.js`;

const deploy = (disk: StorageDriver, clock: FrozenClock, buildId: string, builds: number) =>
  publishBuildAssets({
    disk,
    prefix: PREFIX,
    diskName: 'assets',
    buildId,
    builds,
    assets: [
      { url: fileOf(buildId), contentType: 'text/javascript', body: new TextEncoder().encode('x') },
    ],
    clock,
  });

const kept = async (disk: StorageDriver, builds: readonly string[]): Promise<readonly string[]> => {
  const held: string[] = [];
  for (const build of builds) {
    const file = await disk.exists(retainedFileKey(PREFIX, fileOf(build)));
    const manifest = await disk.exists(manifestKey(PREFIX, build));
    // Together or not at all: a manifest without its file names a 404.
    expect({ build, file }).toEqual({ build, file: manifest });
    if (file) held.push(build);
  }
  return held;
};

describe('the age floor under assets.retain.builds', () => {
  test('six deploys in one hour, builds: 2 — all six stay, then a day later only the window', async () => {
    const clock = frozenClock('2026-12-20T00:00:00Z');
    const disk = memoryStorageDriver({ clock });
    const day = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
    for (const build of day) {
      await deploy(disk, clock, build, 2);
      clock.advance(HOUR / 6);
    }
    expect(await kept(disk, day)).toEqual(day);

    clock.advance(24 * HOUR);
    await deploy(disk, clock, 'b7', 2);
    // b6 was live until this instant: its tabs are the ones opened last.
    expect(await kept(disk, [...day, 'b7'])).toEqual(['b6', 'b7']);
  });

  test('the age is since the build was REPLACED, never since it was published', async () => {
    const clock = frozenClock('2026-12-01T00:00:00Z');
    const disk = memoryStorageDriver({ clock });
    await deploy(disk, clock, 'old', 1);
    // Live for two weeks; a tab opened a minute ago holds its document.
    clock.advance(14 * 24 * HOUR);
    await deploy(disk, clock, 'new', 1);
    expect(await kept(disk, ['old', 'new'])).toEqual(['old', 'new']);

    clock.advance(25 * HOUR);
    await deploy(disk, clock, 'newer', 1);
    expect(await kept(disk, ['old', 'new', 'newer'])).toEqual(['new', 'newer']);
  });

  test('builds keeps more than the floor asks: a slow cadence is counted, not aged', async () => {
    const clock = frozenClock('2026-12-01T00:00:00Z');
    const disk = memoryStorageDriver({ clock });
    for (const build of ['b1', 'b2', 'b3', 'b4']) {
      await deploy(disk, clock, build, 3);
      clock.advance(7 * 24 * HOUR);
    }
    expect(await kept(disk, ['b1', 'b2', 'b3', 'b4'])).toEqual(['b2', 'b3', 'b4']);
  });

  test.each([Number.NaN, -1, 2.5])('a minAgeMs of %p is refused', async (minAgeMs) => {
    const publishing = publishBuildAssets({
      disk: memoryStorageDriver(),
      prefix: PREFIX,
      diskName: 'assets',
      buildId: 'b1',
      builds: 1,
      assets: [],
      minAgeMs,
    });
    await expect(publishing).rejects.toThrow('X_INVARIANT');
  });
});
