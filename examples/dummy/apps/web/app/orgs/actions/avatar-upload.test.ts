// A member's avatar through its two actions, on a real local disk under the app's own scanner: the
// upload waits under `pending/`, a scanned one becomes the ONE avatar, and a member who attaches
// twice at once always keeps the newer.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { memberId, type OrgId } from '@postly/domain';
import { blankRaster, encodeImage } from '@ultimat3/core';
import { type JobDriver, memoryJobDriver } from '@ultimat3/jobs';
import { installJobDriver } from '@ultimat3/jobs/adapter';
import {
  attachmentKey,
  attachmentPrefix,
  defineStorage,
  disk,
  EICAR_TEST_STRING,
  localDriver,
  pendingKey,
  promoteAttachment,
  resetStorage,
  uploadPolicy,
} from '@ultimat3/storage';
import { installUploadScanner } from '@ultimat3/storage/adapter';
import { afterEach, beforeEach, expect, unitTest } from '@ultimat3/testing';
import { DEFAULT_DEMO_MEMBER, DEMO_VIEWERS, demoActorFor } from '../../auth/demo-actor';
import { postlyUploadScanner } from '../../uploads/scanner';
import { AVATAR_UPLOAD, avatarTarget } from '../avatar';
import { warmAvatar } from '../jobs/warm-avatar';
import { attachAvatar, grantAvatarUpload } from './avatar-upload';

const PNG = encodeImage(blankRaster(8, 8));
const FILE = { filename: 'holiday-snap.PNG', contentType: 'image/png', size: PNG.byteLength };
const ada = demoActorFor(DEFAULT_DEMO_MEMBER);
const ORG = String(ada.orgId) as OrgId;
const TARGET = avatarTarget(memberId(DEMO_VIEWERS.ada.member.id));

let root = '';
let queue: JobDriver;
let releases: (() => void)[] = [];

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/postly-avatar-upload-`);
  resetStorage();
  defineStorage({
    disks: { local: localDriver({ root, signingSecret: 's', baseUrl: '/_storage/local' }) },
    default: 'local',
  });
  queue = memoryJobDriver();
  releases = [installJobDriver(queue), installUploadScanner(postlyUploadScanner())];
});

afterEach(async () => {
  for (const release of releases) release();
  resetStorage();
  await rm(root, { recursive: true, force: true });
});

const uploaded = async (name: string, bytes: Uint8Array = PNG): Promise<string> => {
  const key = pendingKey(ORG, name);
  await disk().put(key, bytes, { contentType: 'image/png' });
  return key;
};

/** The first half of an attach: the bytes moved, and nothing after it ran. */
const promoted = (key: string) =>
  promoteAttachment({
    disk: disk(),
    key,
    orgId: ORG,
    target: TARGET,
    policy: uploadPolicy({
      maxBytes: AVATAR_UPLOAD.maxBytes,
      allowedContentTypes: AVATAR_UPLOAD.accept,
    }),
  });

const avatarKeys = async (): Promise<readonly string[]> =>
  (await disk().list({ prefix: attachmentPrefix(ORG, TARGET) })).rows.map((row) => row.key);

const warmed = async (): Promise<readonly unknown[]> =>
  ((await queue.introspect?.list({ name: warmAvatar.name, limit: 10 })) ?? []).map(
    (row) => row.input,
  );

unitTest('the grant is a pending key in the actor’s org, holding only the extension', async () => {
  const grant = await grantAvatarUpload.as(ada, FILE);
  expect(grant.key).toStartWith(`org/${ORG}/pending/`);
  expect(grant.key).toEndWith('.png');
  expect(grant.key).not.toContain('holiday');
  expect(grant).toMatchObject({ method: 'PUT', contentType: 'image/png', maxBytes: FILE.size });
});

unitTest('an SVG and an oversized file are refused before any URL exists', async () => {
  const svg = { ...FILE, filename: 'me.svg', contentType: 'image/svg+xml' };
  await expect(grantAvatarUpload.as(ada, svg)).rejects.toBeUltimateError('X_STORAGE_TYPE_REJECTED');
  const huge = { ...FILE, size: AVATAR_UPLOAD.maxBytes + 1 };
  await expect(grantAvatarUpload.as(ada, huge)).rejects.toBeUltimateError('X_STORAGE_TOO_LARGE');
});

unitTest('the scanned upload is the one avatar: earlier ones and their copies go', async () => {
  const old = attachmentKey(ORG, TARGET, 'old.png');
  await disk().put(old, PNG, { contentType: 'image/png' });
  await disk().put(`${old}@w96-r0123abcd.webp`, PNG, { contentType: 'image/webp' });

  const { key } = await attachAvatar.as(ada, { key: await uploaded('z-new.png') });

  expect(key).toBe(attachmentKey(ORG, TARGET, 'z-new.png'));
  expect(await avatarKeys()).toEqual([key]);
  // Its resizes are paid once, by a job, so no reader's first render decodes the upload.
  expect(await warmed()).toEqual([{ orgId: ORG, key }]);
});

unitTest('an infected upload is refused and attaches nothing', async () => {
  const infected = new Uint8Array([...PNG, ...new TextEncoder().encode(EICAR_TEST_STRING)]);
  const key = await uploaded('bad.png', infected);
  await expect(attachAvatar.as(ada, { key })).rejects.toBeUltimateError(
    'X_STORAGE_UPLOAD_INFECTED',
  );
  expect(await avatarKeys()).toEqual([]);
});

unitTest('two attaches of one member at once leave exactly one avatar', async () => {
  const [first, second] = [await uploaded('a.png'), await uploaded('b.png')];
  await Promise.all([attachAvatar.as(ada, { key: first }), attachAvatar.as(ada, { key: second })]);
  expect(await avatarKeys()).toHaveLength(1);
});

unitTest('an attach that finishes after a newer one never deletes the newer', async ({ clock }) => {
  // The slow attach moved its bytes and died before its prune; the newer one moved after it. Their
  // names sort the other way round, so only the disk's dates can tell which is which.
  const slow = await uploaded('z.png');
  await promoted(slow);
  clock.advance('1s');
  const { key: newer } = await promoted(await uploaded('a.png'));
  // Its retry finishes the work: the prune keeps the current avatar, and that is the one warmed.
  await attachAvatar.as(ada, { key: slow });
  expect(await avatarKeys()).toEqual([newer]);
  expect(await warmed()).toEqual([{ orgId: ORG, key: newer }]);
});

unitTest('a retry whose avatar a later attach replaced attaches nothing back', async () => {
  const key = await uploaded('a.png');
  await attachAvatar.as(ada, { key });
  const { key: newer } = await attachAvatar.as(ada, { key: await uploaded('b.png') });
  await expect(attachAvatar.as(ada, { key })).rejects.toBeUltimateError('X_STORAGE_NOT_FOUND');
  expect(await avatarKeys()).toEqual([newer]);
});
