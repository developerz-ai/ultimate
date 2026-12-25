/**
 * Where a member's avatar lives: what may be uploaded for one, which object under the member's
 * prefix is current, and the short-lived signed GET that renders it. The upload itself is one
 * `uploadFlow()` declaration, `actions/avatar-upload.ts`.
 *
 * Every key is `@ultimat3/storage`'s construction, never this file's string arithmetic, and nothing
 * is created before the first upload: a disk is declared in `app.config.ts` and built once at boot,
 * and the tenant boundary is the key prefix — not a bucket per org, which no driver here can make.
 */

import type { MemberId, OrgId } from '@postly/domain';
import { builtinImageDriver } from '@ultimat3/seo';
import type { AttachmentTarget, StorageListEntry } from '@ultimat3/storage';
import {
  attachmentPrefix,
  disk,
  isStorageError,
  variant,
  variantSourceOf,
} from '@ultimat3/storage';

/** Singular: the segment names one row's field, the way `attachmentKey` composes it. */
export const AVATAR_ENTITY = 'member';
export const AVATAR_FIELD = 'avatar';

/**
 * Images only, and no SVG — an SVG is a script the moment a surface serves it back inline, and
 * an avatar is served back to everyone in the org. 2 MB because an avatar renders at 96px:
 * anything larger is a photo nobody asked to store.
 */
export const AVATAR_UPLOAD = {
  accept: ['image/png', 'image/jpeg', 'image/webp'],
  maxBytes: 2 * 1024 * 1024,
} as const;

/** Short: the URL is a capability, not a CDN address, and it is minted per render. */
export const AVATAR_URL_TTL_MS = 5 * 60_000;

/**
 * The size an avatar is HANDED OUT at: the 96px profile drawn at 2x, in webp. One of
 * `warmAvatar`'s widths, so after the warm job ran the read below is a `stat` and never a decode;
 * a member uploading a 2 MB photo never makes every reader download 2 MB.
 */
export const AVATAR_RENDER_WIDTH = 192;

/** `@ultimat3/seo`'s built-in pipeline over the SAME disk `variant()` writes to — its contract. */
const avatarImages = builtinImageDriver({ read: async (src) => (await disk().get(src)).bytes });

export const avatarTarget = (memberId: MemberId): AttachmentTarget => ({
  entity: AVATAR_ENTITY,
  id: memberId,
  field: AVATAR_FIELD,
});

/**
 * Last upload wins. `lastModified` is the disk's own — the local driver reports the file's mtime,
 * so two uploads inside one millisecond tie and the key breaks it: arbitrary, but never
 * ambiguous. The prefix is the record, there is no key column to read.
 *
 * A disk that reported no date sorts before every dated object; the key still breaks the tie.
 */
const modifiedAt = (object: StorageListEntry): number =>
  object.lastModified?.getTime() ?? Number.NEGATIVE_INFINITY;

const newest = (objects: readonly StorageListEntry[]): StorageListEntry | undefined =>
  objects.reduce<StorageListEntry | undefined>((best, object) => {
    if (best === undefined) return object;
    const [at, bestAt] = [modifiedAt(object), modifiedAt(best)];
    return at > bestAt || (at === bestAt && object.key > best.key) ? object : best;
  }, undefined);

/** An original upload, not one of the resized copies `warmAvatar` and `variant()` keep beside it. */
export const isAvatarOriginal = (key: string): boolean => variantSourceOf(key) === undefined;

/**
 * Every object under the member's avatar prefix, copies included. Listed to exhaustion: `list`
 * answers one page (S3's is 1,000 keys), and what is on the next one is the member's too.
 */
export async function storedAvatars(
  orgId: OrgId,
  memberId: MemberId,
): Promise<readonly StorageListEntry[]> {
  const prefix = attachmentPrefix(orgId, avatarTarget(memberId));
  const stored: StorageListEntry[] = [];
  let cursor: string | null = null;
  do {
    const page = await disk().list({ prefix, cursor });
    stored.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return stored;
}

const currentOf = (stored: readonly StorageListEntry[]): string | undefined =>
  newest(stored.filter((row) => isAvatarOriginal(row.key)))?.key;

/**
 * Deletes every avatar but the current one, copies included, and answers its key. An avatar goes
 * only because a NEWER one stands beside it, so two attaches of one member on two pods agree on
 * which one stays, with no lock: neither can delete the other's and leave the member none.
 */
export async function pruneAvatars(orgId: OrgId, memberId: MemberId): Promise<string | undefined> {
  const stored = await storedAvatars(orgId, memberId);
  const current = currentOf(stored);
  for (const { key } of stored) {
    if (key !== current && variantSourceOf(key)?.source !== current) await disk().delete(key);
  }
  return current;
}

const sizedOf = (key: string) =>
  variant(key, { disk: disk(), images: avatarImages, width: AVATAR_RENDER_WIDTH, format: 'webp' });

/**
 * A signed GET for the member's current avatar at `AVATAR_RENDER_WIDTH`, or `null` before they
 * have uploaded one. `variant()` answers the stored copy, or makes and keeps it on the first ask.
 */
export async function signedAvatarUrl(orgId: OrgId, memberId: MemberId): Promise<string | null> {
  const listed = currentOf(await storedAvatars(orgId, memberId));
  if (listed === undefined) return null;
  let sized: Awaited<ReturnType<typeof sizedOf>>;
  try {
    sized = await sizedOf(listed);
  } catch (error) {
    // An `attachAvatar` replaced and pruned the listed avatar between the list and the read: list
    // once more and read what is current.
    if (!isStorageError(error) || error.code !== 'X_STORAGE_NOT_FOUND') throw error;
    const relisted = currentOf(await storedAvatars(orgId, memberId));
    if (relisted === undefined) return null;
    sized = await sizedOf(relisted);
  }
  return disk().signedUrl(sized.key, { method: 'GET', expiresInMs: AVATAR_URL_TTL_MS });
}
