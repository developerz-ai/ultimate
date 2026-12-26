// How many files the worker of a static export fetches ahead, for every visitor, on a first visit.
// Read off the `sw.js` the build wrote: the list in it is what a browser fetches.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { SERVICE_WORKER_PATH } from './sw-artifacts';

/** `@ultimat3/pwa`'s `serializePrecacheManifest`, on the one line `generateServiceWorker` gives it. */
const MANIFEST_LINE = /^const PRECACHE_MANIFEST=(\[.*\]);$/m;

/** An app may ship a worker of its own, whose list is code and no JSON: its length is not known. */
function lengthOf(list: string): number | undefined {
  try {
    const entries: unknown = JSON.parse(list);
    return Array.isArray(entries) ? entries.length : undefined;
  } catch {
    return undefined;
  }
}

/** `undefined` for an export with no worker, or with one this framework did not write. */
export async function precachedFiles(out: string): Promise<number | undefined> {
  const worker = Bun.file(join(out, SERVICE_WORKER_PATH.slice(1)));
  if (!(await worker.exists())) return undefined;
  const list = MANIFEST_LINE.exec(await worker.text())?.[1];
  return list === undefined ? undefined : lengthOf(list);
}

/** The row under the inventory's own (`renderStaticReport`). */
export const precachedRow = (files: number): string =>
  `  precached  ${SERVICE_WORKER_PATH}  ${String(files)} files, fetched ahead by every visitor`;
