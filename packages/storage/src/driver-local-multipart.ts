// Single responsibility: where the local disk keeps an open upload in parts — one directory per
// session under `.meta/.multipart/`, which no key can name (`META_DIR` is reserved) and `list()`
// never yields. A part's bytes land in a staged file renamed into place, so a dropped part is
// absent rather than torn; its etag and size sit beside it.

// why: Bun has no `mkdir`, no `readdir` and no recursive remove; a session is a directory.
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { renderFixShellArg } from '@ultimat3/core';
import { isGone } from './driver-local-remove';
import { listFailed, readFailed } from './errors';
import type { UploadedPart } from './multipart';
import type { PartStore, StagedSession } from './multipart-staged';
import { META_DIR } from './path';

/** Beside the write staging under `.meta/`, so one reserved segment covers both. */
export const MULTIPART_DIR = `${META_DIR}/.multipart`;

const PART_FILE = /^(\d{1,5})\.part$/;

const isPart = (value: unknown): value is UploadedPart =>
  typeof value === 'object' &&
  value !== null &&
  'partNumber' in value &&
  Number.isSafeInteger(value.partNumber) &&
  'etag' in value &&
  typeof value.etag === 'string' &&
  'size' in value &&
  Number.isSafeInteger(value.size);

const isSession = (value: unknown): value is StagedSession =>
  typeof value === 'object' &&
  value !== null &&
  'key' in value &&
  typeof value.key === 'string' &&
  'contentType' in value &&
  typeof value.contentType === 'string' &&
  'initiated' in value &&
  typeof value.initiated === 'string';

/**
 * `value`, or `absent` where nothing is there any more: an upload ends beside every read of this
 * directory. A refusal is coded and thrown, for what cannot be read is still open: answered as
 * nothing, it is never aborted, and its parts stay for good.
 */
const present = async <T, A>(
  root: string,
  relative: string,
  value: Promise<T>,
  absent: A,
): Promise<T | A> => {
  try {
    return await value;
  } catch (error) {
    if (isGone(error)) return absent;
    const path = renderFixShellArg(`${root}/${relative}`, '<the upload directory>');
    throw readFailed('local', relative, error, `ls -ld ${path}`);
  }
};

/** A file as JSON. One that holds none is being written, or was torn: no session, and no part. */
const jsonAt = async (root: string, relative: string): Promise<unknown> => {
  const text = await present(root, relative, Bun.file(`${root}/${relative}`).text(), undefined);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Upload ids are the disk's own UUIDs; anything else never names a directory here. */
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;

export function localPartStore(root: string): PartStore {
  const under = (uploadId: string): string | undefined =>
    SESSION_ID.test(uploadId) ? `${MULTIPART_DIR}/${uploadId}` : undefined;
  const dirOf = (uploadId: string): string | undefined => {
    const relative = under(uploadId);
    return relative === undefined ? undefined : `${root}/${relative}`;
  };
  const namesIn = (relative: string): Promise<readonly string[]> =>
    present(root, relative, readdir(`${root}/${relative}`), []);
  const sessionAt = async (uploadId: string): Promise<StagedSession | undefined> => {
    const relative = under(uploadId);
    if (relative === undefined) return undefined;
    const session = await jsonAt(root, `${relative}/session.json`);
    return isSession(session) ? session : undefined;
  };

  return {
    async open(uploadId, session): Promise<void> {
      const dir = dirOf(uploadId) ?? '';
      await mkdir(dir, { recursive: true });
      await Bun.write(`${dir}/session.json`, JSON.stringify(session));
    },

    session: sessionAt,

    async writePart(uploadId, part, bytes): Promise<void> {
      const dir = dirOf(uploadId) ?? '';
      const staged = `${dir}/${part.partNumber}.part.tmp`;
      await Bun.write(staged, bytes);
      await Bun.write(`${dir}/${part.partNumber}.json`, JSON.stringify(part));
      await rename(staged, `${dir}/${part.partNumber}.part`);
    },

    async parts(uploadId): Promise<readonly UploadedPart[]> {
      const relative = under(uploadId);
      if (relative === undefined) return [];
      const parts: UploadedPart[] = [];
      for (const name of await namesIn(relative)) {
        const number = PART_FILE.exec(name)?.[1];
        if (number === undefined) continue;
        const part = await jsonAt(root, `${relative}/${number}.json`);
        if (isPart(part)) parts.push(part);
      }
      return parts.sort((a, b) => a.partNumber - b.partNumber);
    },

    read(uploadId, parts): ReadableStream<Uint8Array> {
      const dir = dirOf(uploadId) ?? '';
      let at = 0;
      let current: ReadableStreamDefaultReader<Uint8Array> | undefined;
      return new ReadableStream<Uint8Array>({
        async pull(controller): Promise<void> {
          for (;;) {
            if (current === undefined) {
              const part = parts[at];
              if (part === undefined) {
                controller.close();
                return;
              }
              at += 1;
              current = Bun.file(`${dir}/${part.partNumber}.part`).stream().getReader();
            }
            const next = await current.read();
            if (!next.done) {
              controller.enqueue(next.value);
              return;
            }
            current = undefined;
          }
        },
        async cancel(reason): Promise<void> {
          await current?.cancel(reason);
        },
      });
    },

    async drop(uploadId): Promise<void> {
      const dir = dirOf(uploadId);
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    },

    async sessions(): Promise<readonly (readonly [string, StagedSession])[]> {
      const open: (readonly [string, StagedSession])[] = [];
      try {
        for (const uploadId of await namesIn(MULTIPART_DIR)) {
          const session = await sessionAt(uploadId);
          if (session !== undefined) open.push([uploadId, session]);
        }
      } catch (error) {
        const at = renderFixShellArg(`${root}/${MULTIPART_DIR}`, '<the upload directory>');
        throw listFailed(
          'local',
          MULTIPART_DIR,
          error,
          `ls -lR ${at}   # make it readable by this process, then retry`,
        );
      }
      return open;
    },
  };
}
