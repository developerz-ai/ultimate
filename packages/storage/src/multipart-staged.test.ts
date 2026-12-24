// A part still being written when its upload is dropped: the file it leaves has no session beside it,
// so no sweep would ever list it, and a cancelled upload's bytes would stay on the disk for good.

import { afterEach, beforeEach, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API, no recursive remove and no `readdir`.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import { systemClock } from '@ultimat3/core';
import { localPartStore, MULTIPART_DIR } from './driver-local-multipart';
import { memoryStorageDriver } from './driver-memory';
import { catchError, codeOf } from './driver-s3-fixture';
import { stagedMultipart } from './multipart-staged';

const KEY = 'org/org-1/pending/a.bin';
let root = '';
beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-parts-`);
});
afterEach(() => rm(root, { recursive: true, force: true }));

test('a part that lands after its upload was dropped is refused and leaves nothing', async () => {
  const store = localPartStore(root);
  const parts = stagedMultipart({
    driver: memoryStorageDriver({ signingSecret: 'test-secret' }),
    clock: systemClock,
    store: {
      ...store,
      async writePart(uploadId, part, bytes): Promise<void> {
        await store.drop(uploadId);
        await store.writePart(uploadId, part, bytes);
      },
    },
  });
  const uploadId = await parts.create(KEY, { contentType: 'text/plain' });
  const late = await catchError(async () =>
    parts.receivePart?.(KEY, uploadId, 1, new Uint8Array(9)),
  );
  expect(codeOf(late)).toBe('X_STORAGE_UPLOAD_UNKNOWN');
  expect(await readdir(`${root}/${MULTIPART_DIR}`)).toEqual([]);
});
