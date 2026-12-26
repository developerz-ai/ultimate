// Single responsibility: the local disk's streamed reads — the file opened at the call and again at
// the first pull, so a refusal is coded wherever it comes. A PINNED one has its revision checked
// against the etag both times: the bytes streamed are that revision's or the read refuses.

// why: Bun has no handle API — `Bun.file(path)` reopens the path at every read, which is the race
// this file exists to close, and `Bun.file(fd)` has no positioned read nor a close.
import { type FileHandle, open } from 'node:fs/promises';
import { refusedRead } from './driver-local-object';
import { etagOfFile, headObject } from './driver-local-read';
import { objectNotFound } from './errors';
import { revisionChanged } from './errors-stream';
import { type ByteRange, streamedRange } from './range';

/** What one pull reads: big enough to amortise a syscall, small enough to never matter. */
const CHUNK_BYTES = 256 * 1024;

interface ObjectFile {
  readonly root: string;
  readonly key: string;
  readonly disk: string;
}

export interface PinnedRead extends ObjectFile {
  readonly etag: string;
  readonly range?: ByteRange | undefined;
}

/** Closed, whatever the close says: a read that has its answer does not trade it for a close error. */
const closeQuietly = async (handle: FileHandle | undefined): Promise<void> => {
  try {
    await handle?.close();
  } catch {
    // Already closed, or the OS refused: either way the descriptor is no longer this read's.
  }
};

const openFile = ({ root, key, disk }: ObjectFile): Promise<FileHandle> =>
  open(`${root}/${key}`, 'r').catch(refusedRead(root, key, disk));

/** Nothing when the object's file opens for reading; the coded reason when it does not. */
export async function assertOpens(file: ObjectFile): Promise<void> {
  await closeQuietly(await openFile(file));
}

/**
 * The object at `key` whatever its revision, bytes `[first, end)`; all of it where neither is given.
 * Opened NOW and closed again, or a file nobody may read answered with a stream and refused with a
 * bare `EACCES` once the headers had left.
 */
export async function streamCurrent(
  file: ObjectFile,
  first = 0,
  end = Number.POSITIVE_INFINITY,
): Promise<ReadableStream<Uint8Array>> {
  await assertOpens(file);
  return streamOf(file, () => openFile(file), first, end);
}

/**
 * One open file, proved to be revision `etag`: opened FIRST, then described by path. A write landing
 * in between leaves the handle on the old bytes and the description on the new ones, so it refuses
 * — never serves a mismatch. A commit writes the sidecar before it renames the bytes, so a handle
 * on new bytes always meets a description at least that new.
 */
async function openChecked(read: PinnedRead): Promise<{ handle: FileHandle; size: number }> {
  const { root, key, disk, etag } = read;
  const handle = await openFile(read);
  try {
    const entry = await headObject(root, key, () => etagOfFile(root, key, disk));
    if (entry === undefined) throw objectNotFound(disk, key);
    if (entry.etag !== etag) throw revisionChanged(disk, key, etag);
    return { handle, size: (await handle.stat()).size };
  } catch (error) {
    await closeQuietly(handle);
    throw error;
  }
}

/**
 * The object at `key` as revision `etag`, or `X_STORAGE_OBJECT_CHANGED`; `range` as `streamRange`.
 * Checked NOW and closed again, so a stream nobody reads holds no descriptor; the first pull reopens
 * and checks the ETAG again. Never the inode alone: ext4 hands a freed inode straight back, so two
 * puts left v3 at v1's inode number and it was served under v1's etag.
 */
export async function streamPinned(read: PinnedRead): Promise<ReadableStream<Uint8Array>> {
  const { key, range } = read;
  const checked = await openChecked(read);
  await closeQuietly(checked.handle);
  const { size } = checked;
  const [first, last] =
    range === undefined ? [0, size - 1] : streamedRange('local', key, range, size);
  // The same etag is the same bytes, so the same size: the etag check is the whole proof.
  const reopen = async (): Promise<FileHandle> => (await openChecked(read)).handle;
  return streamOf(read, reopen, first, last + 1);
}

/** `[first, end)` off one handle opened at the first pull, closed on the last byte, a cancel or a failure. */
function streamOf(
  { root, key, disk }: ObjectFile,
  opener: () => Promise<FileHandle>,
  first: number,
  end: number,
): ReadableStream<Uint8Array> {
  let position = first;
  let handle: FileHandle | undefined;
  const close = async (): Promise<void> => {
    await closeQuietly(handle);
    handle = undefined;
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const want = Math.min(CHUNK_BYTES, end - position);
          if (want <= 0) {
            await close();
            return controller.close();
          }
          handle ??= await opener();
          const buffer = new Uint8Array(want);
          const { bytesRead } = await handle
            .read(buffer, 0, want, position)
            .catch(refusedRead(root, key, disk));
          if (bytesRead === 0) {
            await close();
            return controller.close();
          }
          position += bytesRead;
          controller.enqueue(bytesRead === want ? buffer : buffer.subarray(0, bytesRead));
        } catch (error) {
          await close();
          controller.error(error);
        }
      },
      cancel: close,
    },
    // Pulled only when read: the default high-water mark of 1 pulls once at construction, which
    // opened a descriptor for a body nobody would ever read (a 304, a dropped client).
    { highWaterMark: 0 },
  );
}
