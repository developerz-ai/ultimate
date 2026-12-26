// Single responsibility: the local disk's streamed reads — the file opened at the call and again at
// the first pull, so a refusal is coded wherever it comes. A PINNED one has its revision checked
// against the etag both times: the bytes streamed are that revision's or the read refuses.

// why: Bun has no handle API — `Bun.file(path)` reopens the path at every read, which is the race
// this file exists to close, and `Bun.file(fd)` has no positioned read nor a close. Its `stat()`
// has no `bigint`, and an inode number may be more than a `number` holds.
import { type FileHandle, open, stat } from 'node:fs/promises';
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

/** A directory opens too, and refuses at the first read: it is looked at here, while it can be refused. */
async function openFile({ root, key, disk }: ObjectFile): Promise<FileHandle> {
  const handle = await open(`${root}/${key}`, 'r').catch(refusedRead(root, key, disk));
  try {
    if ((await handle.stat()).isFile()) return handle;
    throw objectNotFound(disk, key);
  } catch (error) {
    await closeQuietly(handle);
    return refusedRead(root, key, disk)(error);
  }
}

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
 * Whether the path still leads to the file that is open. By inode, which is sound for as long as the
 * handle is: a number is free for another file only once nobody holds this one.
 */
async function isStillAt({ root, key, disk }: ObjectFile, handle: FileHandle): Promise<boolean> {
  const [opened, there] = await Promise.all([
    handle.stat({ bigint: true }),
    stat(`${root}/${key}`, { bigint: true }),
  ]).catch(refusedRead(root, key, disk));
  return opened.ino === there.ino && opened.dev === there.dev;
}

/**
 * One open file, proved to be revision `etag`: opened FIRST, then described by path, and the path
 * looked at last. A write landing in between leaves the handle on other bytes than the description,
 * so it refuses, also where the described revision was put back meanwhile. A commit writes the
 * sidecar before it renames the bytes, so a handle on new bytes always meets a description at least
 * that new.
 */
async function openChecked(read: PinnedRead): Promise<{ handle: FileHandle; size: number }> {
  const { root, key, disk, etag } = read;
  const handle = await openFile(read);
  try {
    const entry = await headObject(root, key, () => etagOfFile(root, key, disk));
    if (entry === undefined) throw objectNotFound(disk, key);
    if (entry.etag !== etag || !(await isStillAt(read, handle))) {
      throw revisionChanged(disk, key, etag);
    }
    return { handle, size: (await handle.stat()).size };
  } catch (error) {
    await closeQuietly(handle);
    throw error;
  }
}

/**
 * The object at `key` as revision `etag`, or `X_STORAGE_OBJECT_CHANGED`; `range` as `streamRange`.
 * Checked NOW and closed again, so a stream nobody reads holds no descriptor; the first pull reopens
 * and checks the ETAG again. Never the inode across the two: ext4 hands a freed one straight back,
 * so two puts left v3 at v1's inode number and it was served under v1's etag.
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

/**
 * `[first, end)` off one handle opened at the first pull, closed before the last byte is handed over,
 * on a cancel or on a failure: a caller who has every byte need not ask once more.
 */
function streamOf(
  { root, key, disk }: ObjectFile,
  opener: () => Promise<FileHandle>,
  first: number,
  end: number,
): ReadableStream<Uint8Array> {
  let position = first;
  let last = end;
  let handle: FileHandle | undefined;
  const close = async (): Promise<void> => {
    await closeQuietly(handle);
    handle = undefined;
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (handle === undefined) {
            handle = await opener();
            // A write renames another file into place, so this one's size stays what it is now.
            last = Math.min(end, (await handle.stat()).size);
          }
          const want = Math.max(0, Math.min(CHUNK_BYTES, last - position));
          const buffer = new Uint8Array(want);
          const { bytesRead } = await handle
            .read(buffer, 0, want, position)
            .catch(refusedRead(root, key, disk));
          position += bytesRead;
          const ended = bytesRead === 0 || position >= last;
          if (ended) await close();
          if (bytesRead > 0) {
            controller.enqueue(bytesRead === want ? buffer : buffer.subarray(0, bytesRead));
          }
          if (ended) controller.close();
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
