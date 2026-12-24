// A double tap, or a client that sends its confirm again while the first still runs on another pod.
// Both are told of the attached file, by the object or by `X_STORAGE_ALREADY_PROMOTED`, never that it
// does not exist. Between the first call's copy and its delete a second one looks just like the
// retry of a call that died there, so there it is answered the object too.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import { frozenClock } from '@ultimat3/core';
import { attachmentKey, pendingKey, pendingPrefix } from './attachment';
import {
  confirm,
  DISKS,
  HELD,
  mintingEtags,
  ORG,
  overlapped,
  PNG,
  TARGET,
  type Told,
  UNFINISHED,
} from './attachment-overlap-fixture';
import { bytesOf } from './driver-s3-fixture';
import { installUploadScanner } from './upload-scanner';

const KEY = pendingKey(ORG, 'u-1.png');
const ATTACHED = attachmentKey(ORG, TARGET, 'u-1.png');
const MOVED = ['moved', ATTACHED] as const;
const TOLD_WHERE = ['X_STORAGE_ALREADY_PROMOTED', ATTACHED] as const;
/** Either is an answer an app can act on: both name the file that is attached. */
const HEARD: readonly Told[] = [MOVED, TOLD_WHERE];
const clock = frozenClock('2026-12-01T00:00:00Z');

let root = '';
beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-overlap-`);
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe.each(DISKS)('on the %s disk', (_name, make) => {
  const open = () => make(root, clock);

  test.each(HELD)('one confirm held %s its %s: both hear of the one file', async (when, method) => {
    const disk = open();
    await disk.put(KEY, PNG, { contentType: 'image/png' });
    const told = await overlapped(disk, KEY, [when, method]);
    // The held call of `after delete` had finished, so the other is the one that is told.
    const twice = UNFINISHED.has(`${when} ${method}`);
    const said = [told.held, told.other].sort((a) => (a[0] === 'moved' ? -1 : 1));
    expect(said).toEqual([MOVED, twice ? MOVED : TOLD_WHERE]);
    expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
    expect(await disk.exists(KEY)).toBe(false);
  });

  test('four at once: every one hears of the one file', async () => {
    const disk = open();
    await disk.put(KEY, PNG, { contentType: 'image/png' });
    const told = await Promise.all([1, 2, 3, 4].map(() => confirm(disk, KEY)));
    expect(told).toContainEqual(MOVED);
    for (const each of told) expect(HEARD).toContainEqual(each);
    expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
    expect(await disk.exists(KEY)).toBe(false);
  });

  test('a refusal of the file itself is never answered as a file that was attached', async () => {
    const disk = open();
    await disk.put(ATTACHED, PNG, { contentType: 'image/png' });
    await disk.put(KEY, bytesOf('<!DOCTYPE html><p>'), { contentType: 'image/png' });
    expect(await confirm(disk, KEY)).toEqual(['X_STORAGE_TYPE_REJECTED', undefined]);
  });

  // The attempt is a copy of its own, so it outlives the pending object the other call deleted.
  test.each(HELD)('with a scanner, held %s its %s: the same', async (when, method) => {
    const release = installUploadScanner({ name: 'ok', scan: async () => ({ verdict: 'clean' }) });
    try {
      for (const disk of [open(), mintingEtags(open())]) {
        await disk.put(KEY, PNG, { contentType: 'image/png' });
        const told = await overlapped(disk, KEY, [when, method]);
        for (const each of [told.held, told.other]) {
          expect(HEARD).toContainEqual(each);
        }
        // Its first copy is the attempt's, and the other call has finished since: it is told.
        if (method === 'copy') expect(told.held).toEqual(TOLD_WHERE);
        expect((await disk.list({ prefix: pendingPrefix(ORG) })).rows).toEqual([]);
        await disk.delete(ATTACHED);
      }
    } finally {
      release();
    }
  });
});
