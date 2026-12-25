// A Complete is asked twice: its answer was lost, or the client sent it again. The file is stored
// by then and its session gone, and "send every part again" is what a 404 tells a phone that has
// just finished sending two gigabytes.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import { acceptSignedPart } from './accept-part';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';
import { s3Driver } from './driver-s3';
import { catchError, codeOf, FAKE_ENV, FakeS3Client } from './driver-s3-fixture';
import { abortUpload, completeUpload, grantMultipart, signPart } from './grant-multipart';
import { uploadPolicy } from './upload';

const BODY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const policy = uploadPolicy({ maxBytes: 1024, allowedContentTypes: ['image/png'] });

let root = '';
let fake = new FakeS3Client();
beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-complete-`);
  fake = new FakeS3Client();
});
afterEach(() => rm(root, { recursive: true, force: true }));

const DISKS: readonly (readonly [string, () => StorageDriver])[] = [
  ['memory', () => memoryStorageDriver({ signingSecret: 'test-secret' })],
  ['local', () => localDriver({ root, signingSecret: 'test-secret' })],
  ['s3', () => s3Driver({ bucket: 'b', client: fake, fetch: fake.fetch, env: FAKE_ENV })],
];

/** An upload with its one part on the disk, as `completeUpload` is asked for it. */
const sent = async (disk: StorageDriver) => {
  const request = { filename: 'a.png', contentType: 'image/png', size: BODY.byteLength };
  const { key, uploadId } = await grantMultipart({ disk, orgId: 'org-1', request, policy });
  const session = { disk, orgId: 'org-1', key, uploadId };
  const url = await signPart({ ...session, policy, partNumber: 1, size: BODY.byteLength });
  if (disk.name === 's3') await fake.fetch(url, { method: 'PUT', headers: {}, body: BODY });
  else await acceptSignedPart({ disk, url, bytes: BODY, orgId: 'org-1' });
  return { ...session, parts: [{ partNumber: 1 }], policy };
};

describe.each(DISKS)('on the %s disk', (_name, open) => {
  test('a Complete sent again answers the object it made', async () => {
    const upload = await sent(open());
    const first = await completeUpload(upload);
    const again = await completeUpload(upload);
    expect([again.key, again.size, again.etag]).toEqual([first.key, first.size, first.etag]);
  });

  test('an upload that was aborted is still unknown', async () => {
    const upload = await sent(open());
    await abortUpload(upload);
    expect(codeOf(await catchError(() => completeUpload(upload)))).toBe('X_STORAGE_UPLOAD_UNKNOWN');
  });

  test('a session id that names nothing learns nothing about a file already attached', async () => {
    const disk = open();
    const key = 'org/org-1/post/p-1/cover/a.png';
    await disk.put(key, BODY);
    const asked = {
      disk,
      orgId: 'org-1',
      key,
      uploadId: 'none',
      parts: [{ partNumber: 1 }],
      policy,
    };
    expect(codeOf(await catchError(() => completeUpload(asked)))).toBe('X_STORAGE_UPLOAD_UNKNOWN');
  });
});

describe('a Complete whose answer is lost', () => {
  const disk = () => s3Driver({ bucket: 'b', client: fake, fetch: fake.fetch, env: FAKE_ENV });

  test('landed: the object is answered', async () => {
    const upload = await sent(disk());
    fake.loseAnswerOf = 'complete-after';
    expect((await completeUpload(upload)).size).toBe(BODY.byteLength);
  });

  test('never arrived: unknown, the parts kept, and asked again it completes', async () => {
    const upload = await sent(disk());
    fake.loseAnswerOf = 'complete-before';
    const lost = await catchError(() => completeUpload(upload));
    expect(codeOf(lost)).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
    expect((await completeUpload(upload)).size).toBe(BODY.byteLength);
  });
});
