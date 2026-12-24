// What a confirm finds at the row's key when it is not the first to write there: its own unfinished
// move, a finished one, or somebody else's file. The app writes its row on the object it is answered,
// so a retry refused for good is a file with no row, and a wrong yes is a row on a wrong file.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import { type FrozenClock, frozenClock, installLogSink } from '@ultimat3/core';
import { attachmentKey, pendingKey, promoteAttachment } from './attachment';
import { confirm, DISKS, mintingEtags, ORG, PNG, TARGET } from './attachment-overlap-fixture';
import type { StorageDriver } from './driver';
import { deleteFailed } from './errors';
import { writeOutcomeUnknown } from './errors-stream';
import { uploadPolicy } from './upload';

const KEY = pendingKey(ORG, 'cover.png');
const ATTACHED = attachmentKey(ORG, TARGET, 'cover.png');
const MOVED = ['moved', ATTACHED] as const;
const PNG_TYPE = { contentType: 'image/png' };
/** The same length as `PNG`, and another picture. */
const OTHER = new Uint8Array([...PNG.slice(0, -1), 7]);
const LONGER = new Uint8Array([...PNG, 1, 2, 3]);

let root = '';
let clock: FrozenClock = frozenClock();
beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-retry-`);
  clock = frozenClock('2026-12-01T00:00:00Z');
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** `disk` with `method` answering through `once` the first time it is called. */
const failingOnce = <K extends 'copy' | 'delete' | 'get'>(
  disk: StorageDriver,
  method: K,
  once: (call: () => Promise<unknown>, key: string) => Promise<never>,
): StorageDriver => {
  const call = disk[method].bind(disk) as (...args: readonly unknown[]) => Promise<unknown>;
  let failed = false;
  return Object.assign(Object.create(disk), {
    [method]: async (...args: readonly unknown[]) => {
      if (failed) return call(...args);
      failed = true;
      return once(() => call(...args), String(args[method === 'copy' ? 1 : 0]));
    },
  });
};

const KINDS = DISKS.flatMap(([name, open]) => [
  [name, open] as const,
  [
    `${name}, an etag of its own per copy,`,
    (...args: Parameters<typeof open>) => mintingEtags(open(...args)),
  ] as const,
]);

describe.each(KINDS)('on the %s disk', (_name, open) => {
  test('this upload is there and still pending: the earlier confirm is finished', async () => {
    const disk = open(root, clock);
    await disk.put(KEY, PNG, PNG_TYPE);
    clock.advance(5_000);
    await disk.copy(KEY, ATTACHED);
    clock.advance(5_000);
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
    expect(await disk.exists(KEY)).toBe(false);
  });

  test('this upload is there and pending no more: told where it is', async () => {
    const disk = open(root, clock);
    await disk.put(KEY, PNG, PNG_TYPE);
    clock.advance(5_000);
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    expect(await confirm(disk, KEY)).toEqual(['X_STORAGE_ALREADY_PROMOTED', ATTACHED]);
  });

  test.each([
    ['another length', LONGER],
    ['the same length', OTHER],
  ])('another file, %s, attached since: refused, and both files kept', async (_what, theirs) => {
    const disk = open(root, clock);
    await disk.put(KEY, PNG, PNG_TYPE);
    clock.advance(5_000);
    await disk.put(ATTACHED, theirs, PNG_TYPE);
    clock.advance(5_000);
    expect((await confirm(disk, KEY))[0]).toBe('X_STORAGE_OBJECT_CHANGED');
    expect((await disk.get(ATTACHED)).bytes).toEqual(theirs);
    expect((await disk.get(KEY)).bytes).toEqual(PNG);
  });

  // AWS dates an upload in parts by its start, so the refusal may only claim what that date proves.
  test('the refusal says the upload BEGAN before the other file, never that it had ended', async () => {
    const disk = open(root, clock);
    await disk.put(KEY, PNG, PNG_TYPE);
    clock.advance(5_000);
    await disk.put(ATTACHED, LONGER, PNG_TYPE);
    const policy = uploadPolicy({ maxBytes: 1_024 });
    const input = { disk, key: KEY, orgId: ORG, target: TARGET, policy };
    await expect(promoteAttachment(input)).rejects.toMatchObject({
      code: 'X_STORAGE_OBJECT_CHANGED',
      cause: `"${ATTACHED}" was given another file after the upload of "${KEY}" began, or in the same second, so this upload was not attached: neither file was touched`,
    });
  });

  // S3 dates an object to the second, so one instant on both is an order nobody can read.
  test.each([
    ['another length', LONGER],
    ['the same length', OTHER],
  ])('another file, %s, of the same instant: refused, both kept', async (_what, theirs) => {
    const disk = open(root, clock);
    await disk.put(KEY, PNG, PNG_TYPE);
    await disk.put(ATTACHED, theirs, PNG_TYPE);
    expect((await confirm(disk, KEY))[0]).toBe('X_STORAGE_OBJECT_CHANGED');
    expect((await disk.get(ATTACHED)).bytes).toEqual(theirs);
    expect((await disk.get(KEY)).bytes).toEqual(PNG);
  });

  test('this upload is there, copied in the instant it was put: the confirm is finished', async () => {
    const disk = open(root, clock);
    await disk.put(KEY, PNG, PNG_TYPE);
    await disk.copy(KEY, ATTACHED);
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
    expect(await disk.exists(KEY)).toBe(false);
  });

  test('the upload is swept away mid-confirm, under a key that holds another file: not found', async () => {
    const inner = open(root, clock);
    await inner.put(ATTACHED, LONGER, PNG_TYPE);
    clock.advance(5_000);
    await inner.put(KEY, PNG, PNG_TYPE);
    const disk = failingOnce(inner, 'get', async (call) => {
      await inner.delete(KEY);
      await call();
      return expect.unreachable('a read of a key that was just deleted');
    });
    expect(await confirm(disk, KEY)).toEqual(['X_STORAGE_NOT_FOUND', undefined]);
    expect((await inner.get(ATTACHED)).bytes).toEqual(LONGER);
  });

  // `pendingKey` is exported: an app that names every cover `cover.png` replaces it by a new upload.
  test.each([
    ['another file', LONGER],
    ['the same file', PNG],
  ])('%s attached before this upload was put is replaced', async (_what, earlier) => {
    const disk = open(root, clock);
    await disk.put(ATTACHED, earlier, PNG_TYPE);
    clock.advance(5_000);
    await disk.put(KEY, PNG, PNG_TYPE);
    clock.advance(5_000);
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
    expect(await disk.exists(KEY)).toBe(false);
  });

  test('the pending object cannot be deleted: the file is answered, and the log says so', async () => {
    const inner = open(root, clock);
    const disk = failingOnce(inner, 'delete', async (_call, key) => {
      throw deleteFailed('test', key, 'AccessDenied', 'grant the delete');
    });
    await disk.put(KEY, PNG, PNG_TYPE);
    clock.advance(5_000);
    const lines: Record<string, unknown>[] = [];
    const release = installLogSink((line) => lines.push(JSON.parse(line)));
    try {
      expect(await confirm(disk, KEY)).toEqual(MOVED);
    } finally {
      release();
    }
    expect(lines).toMatchObject([
      { level: 'warn', msg: 'storage.promote.pending_kept', key: KEY, attachedKey: ATTACHED },
    ]);
    expect(await inner.exists(KEY)).toBe(true);
    // The app's own write may have failed after it: the retry is answered too.
    clock.advance(5_000);
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    expect(await inner.exists(KEY)).toBe(false);
  });

  test.each(['landed', 'never arrived'])(
    'the copy got no answer and %s: said as it is, and the retry is answered',
    async (which) => {
      const disk = failingOnce(open(root, clock), 'copy', async (call, key) => {
        if (which === 'landed') await call();
        throw writeOutcomeUnknown('test', key, 'closed', { size: PNG.byteLength, etag: undefined });
      });
      await disk.put(KEY, PNG, PNG_TYPE);
      clock.advance(5_000);
      expect(await confirm(disk, KEY)).toEqual(['X_STORAGE_WRITE_OUTCOME_UNKNOWN', undefined]);
      clock.advance(5_000);
      expect(await confirm(disk, KEY)).toEqual(MOVED);
      expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
      expect(await disk.exists(KEY)).toBe(false);
    },
  );
});
